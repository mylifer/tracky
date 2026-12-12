import { describe, expect, it } from "vitest";
import type { Tag } from "../api";
import { formatDurationLabel, formatMinutes, parseSmartAction } from "./smartActions";

const PROJECTS: Tag[] = [
  { id: "p1", name: "Trumore", kind: "project", color: 1, archived: false },
  { id: "p2", name: "Togg Mobil", kind: "project", color: 2, archived: false },
  { id: "p3", name: "Kum", kind: "project", color: 3, archived: false },
];

// 5 Aralık 2026 Cumartesi
const NOW = new Date(2026, 11, 5);

describe("parseSmartAction", () => {
  it("parses plan block with time range, project, and description", () => {
    const a = parseSmartAction("bugün 14-15 Trumore tasarım toplantısı", PROJECTS, NOW);
    expect(a).toEqual({
      kind: "add-plan",
      dateIso: "2026-12-05",
      dayLabel: "Bugün",
      startMin: 14 * 60,
      endMin: 15 * 60,
      project: PROJECTS[0],
      note: "tasarım toplantısı",
    });
  });

  it("parses plan block with minutes, yesterday, and multi-word project", () => {
    const a = parseSmartAction("dün 09:30-11:15 Togg Mobil sprint planlama ekle", PROJECTS, NOW);
    expect(a).toEqual({
      kind: "add-plan",
      dateIso: "2026-12-04",
      dayLabel: expect.stringContaining("Dün"),
      startMin: 9 * 60 + 30,
      endMin: 11 * 60 + 15,
      project: PROJECTS[1],
      note: "sprint planlama",
    });
  });

  it("ignores invalid time range where end <= start", () => {
    expect(parseSmartAction("15-14 Trumore toplantı", PROJECTS, NOW)).toBeNull();
  });

  it("parses assign-recent with minutes and hours", () => {
    expect(parseSmartAction("son 30 dk Trumore", PROJECTS, NOW)).toEqual({
      kind: "assign-recent",
      minutes: 30,
      project: PROJECTS[0],
    });
    expect(parseSmartAction("son 1,5 saat Kum", PROJECTS, NOW)).toEqual({
      kind: "assign-recent",
      minutes: 90,
      project: PROJECTS[2],
    });
  });

  it("parses custom pause durations in both word orders", () => {
    expect(parseSmartAction("20 dk duraklat", PROJECTS, NOW)).toEqual({
      kind: "pause",
      minutes: 20,
    });
    expect(parseSmartAction("duraklat 2 saat", PROJECTS, NOW)).toEqual({
      kind: "pause",
      minutes: 120,
    });
    expect(parseSmartAction("45 dakika mola", PROJECTS, NOW)).toEqual({
      kind: "pause",
      minutes: 45,
    });
  });

  it("parses timesheet send / open shortcuts", () => {
    expect(parseSmartAction("dünü sheets'e gönder", PROJECTS, NOW)).toEqual({
      kind: "go-timesheet",
      dateIso: "2026-12-04",
      dayLabel: expect.stringContaining("Dün"),
    });
    expect(parseSmartAction("bugünü gönder", PROJECTS, NOW)).toEqual({
      kind: "go-timesheet",
      dateIso: "2026-12-05",
      dayLabel: "Bugün",
    });
  });

  it("parses direct day navigation (yesterday, weekday, Turkish month date)", () => {
    expect(parseSmartAction("düne git", PROJECTS, NOW)).toEqual({
      kind: "go-day",
      dateIso: "2026-12-04",
      dayLabel: expect.stringContaining("Dün"),
    });
    // 5 Aralık 2026 Cumartesi -> son Pazartesi 30 Kasım 2026
    expect(parseSmartAction("pazartesi", PROJECTS, NOW)).toEqual({
      kind: "go-day",
      dateIso: "2026-11-30",
      dayLabel: expect.stringContaining("Pazartesi"),
    });
    expect(parseSmartAction("1 aralık", PROJECTS, NOW)).toEqual({
      kind: "go-day",
      dateIso: "2026-12-01",
      dayLabel: expect.any(String),
    });
  });

  it("does not hijack natural-language questions as day navigation", () => {
    expect(parseSmartAction("dün kaç saat", PROJECTS, NOW)).toBeNull();
    expect(parseSmartAction("bugün toplantı", PROJECTS, NOW)).toBeNull();
    expect(parseSmartAction("bu ay kalan bütçe", PROJECTS, NOW)).toBeNull();
  });

  it("formats minutes and durations cleanly", () => {
    expect(formatMinutes(9 * 60 + 5)).toBe("09:05");
    expect(formatDurationLabel(30)).toBe("30 dakika");
    expect(formatDurationLabel(60)).toBe("1 saat");
    expect(formatDurationLabel(90)).toBe("1 sa 30 dk");
  });

  it("does not misparse ISO date as time range and respects defaultDayIso", () => {
    expect(parseSmartAction("2026-12-01 Trumore", PROJECTS, NOW)).toBeNull();
    expect(parseSmartAction("2026-12-01 10-11 Trumore tasarım", PROJECTS, NOW)).toMatchObject({
      kind: "add-plan",
      dateIso: "2026-12-01",
      startMin: 10 * 60,
      endMin: 11 * 60,
      note: "tasarım",
    });
    expect(parseSmartAction("10-11 Trumore sprint", PROJECTS, NOW, "2026-12-03")).toMatchObject({
      kind: "add-plan",
      dateIso: "2026-12-03",
      note: "sprint",
    });
  });

  it("keeps note words next to time range and requires leading word boundary for project names", () => {
    const withShort = [...PROJECTS, { id: "p4", name: "Api", kind: "project" as const, color: 4, archived: false }];
    expect(parseSmartAction("10-11 kapı toplantısı", withShort, NOW)).toBeNull();
    expect(parseSmartAction("sprint 14-15 Trumore toplantı", PROJECTS, NOW)).toMatchObject({
      kind: "add-plan",
      note: "sprint toplantı",
    });
    expect(parseSmartAction("14- 15 Trumore inceleme", PROJECTS, NOW)).toMatchObject({
      kind: "add-plan",
      startMin: 14 * 60,
      endMin: 15 * 60,
      note: "inceleme",
    });
  });

  it("parses dot clock ranges, start+duration, and relative 'son X dk ... blok' commands", () => {
    expect(parseSmartAction("dün 14.00-15.30 Trumore API revizyonu", PROJECTS, NOW)).toMatchObject({
      kind: "add-plan",
      dateIso: "2026-12-04",
      startMin: 14 * 60,
      endMin: 15 * 60 + 30,
      note: "API revizyonu",
    });
    expect(parseSmartAction("10:00 45dk Trumore toplantı", PROJECTS, NOW)).toMatchObject({
      kind: "add-plan",
      dateIso: "2026-12-05",
      startMin: 10 * 60,
      endMin: 10 * 60 + 45,
      note: "toplantı",
    });
    expect(parseSmartAction("dün 09.30 1.5 saat Trumore tasarım", PROJECTS, NOW)).toMatchObject({
      kind: "add-plan",
      dateIso: "2026-12-04",
      startMin: 9 * 60 + 30,
      endMin: 11 * 60,
      note: "tasarım",
    });
    const at1430 = new Date(2026, 11, 5, 14, 30, 0);
    expect(parseSmartAction("son 45 dk Trumore API revizyonu blok", PROJECTS, at1430)).toMatchObject({
      kind: "add-plan",
      dateIso: "2026-12-05",
      startMin: 13 * 60 + 45,
      endMin: 14 * 60 + 30,
      note: "API revizyonu",
    });
  });

  it("rejects rolled-over invalid ISO dates and never creates future-ending relative blocks", () => {
    expect(parseSmartAction("2026-02-31", PROJECTS, NOW)).toBeNull();
    const at1403 = new Date(2026, 11, 5, 14, 3, 0);
    expect(parseSmartAction("son 30 dk Trumore blok", PROJECTS, at1403)).toMatchObject({
      kind: "add-plan",
      startMin: 13 * 60 + 30,
      endMin: 14 * 60,
    });
    const at0003 = new Date(2026, 11, 5, 0, 3, 0);
    // 00:03'te 5 dakikalık geriye dönük blok oluşamaz; en azından assign-recent'a düşer.
    expect(parseSmartAction("son 30 dk Trumore blok", PROJECTS, at0003)).toMatchObject({
      kind: "assign-recent",
      minutes: 30,
    });
  });

  it("strips Turkish apostrophe and suffix on project name when building block note", () => {
    expect(parseSmartAction("14-15 Trumore'a sprint toplantı", PROJECTS, NOW)).toMatchObject({
      kind: "add-plan",
      project: { id: "p1" },
      note: "sprint toplantı",
    });
  });
});
