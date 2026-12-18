import { describe, expect, it } from "vitest";
import { NO_PROJECT, type PlanBlock, type Tag, type WindowSpan, type WorkBlock } from "../../api";
import { buildDayReviews } from "./gaps";

const tag = (id: string, name: string): Tag => ({ id, kind: "project", name, color: 1 });

const win = (
  start: string,
  end: string,
  appId: string,
  title: string,
  opts: { domain?: string | null; projectId?: string | null } = {},
): WindowSpan => ({
  start,
  end,
  appId,
  appName: appId,
  title,
  categoryId: null,
  projectId: opts.projectId ?? null,
  domain: opts.domain ?? null,
});

const blk = (start: string, end: string, projectId: string | null): WorkBlock => ({
  start,
  end,
  activeSeconds: Math.round((+new Date(end) - +new Date(start)) / 1000),
  categoryId: null,
  projectId,
  switches: 1,
  topApps: [],
});

const plan = (id: string, start: string, end: string, projectId: string | null): PlanBlock => ({
  id,
  start,
  end,
  projectId,
  note: "",
});

describe("buildDayReviews", () => {
  it("groups close unassigned windows into a related gap (>= 15m) and drops unrelated/short noise", () => {
    const p1 = tag("p1", "Trumore");
    const p2 = tag("p2", "Portal");
    const tags = new Map([
      ["p1", p1],
      ["p2", p2],
    ]);
    const days = buildDayReviews(
      [
        // 05:10–05:40 alakasız erken saat (komşu proje yok) -> elenmeli
        win("2026-12-17T05:10:00+03:00", "2026-12-17T05:40:00+03:00", "Safari", "Haberler"),
        win("2026-12-17T09:00:00+03:00", "2026-12-17T10:30:00+03:00", "VSCode", "trumore", { projectId: "p1" }),
        // 10:32–11:00 (28 dk, Trumore ve Portal arası) -> gösterilmeli
        win("2026-12-17T10:32:00+03:00", "2026-12-17T10:50:00+03:00", "Safari", "Todoist", { domain: "todoist.com" }),
        win("2026-12-17T10:52:00+03:00", "2026-12-17T11:00:00+03:00", "Claude", "API yardım"),
        // 12:05–12:12 (7 dk, < 15 dk) -> elenmeli
        win("2026-12-17T12:05:00+03:00", "2026-12-17T12:12:00+03:00", "Slack", "Kısa mesaj"),
        // NO_PROJECT ("İş dışı") boşluk sayılmamalı
        win("2026-12-17T12:20:00+03:00", "2026-12-17T12:45:00+03:00", "Mail", "Kişisel", { projectId: NO_PROJECT }),
      ],
      [
        blk("2026-12-17T09:00:00+03:00", "2026-12-17T10:30:00+03:00", "p1"),
        blk("2026-12-17T11:05:00+03:00", "2026-12-17T12:00:00+03:00", "p2"),
      ],
      tags,
    );
    expect(days).toHaveLength(1);
    const day = days[0];
    expect(day.assignedBlocks).toHaveLength(2);
    expect(day.gaps).toHaveLength(1);
    const gap = day.gaps[0];
    expect(gap.apps.map((a) => a.label)).toEqual(["todoist.com", "Claude"]);
    expect(gap.before?.id).toBe("p1");
    expect(gap.after?.id).toBe("p2");
    expect(gap.likely).toBe("p1");
    expect(gap.relation).toBe("Trumore devamı");
  });

  it("subtracts approved plan blocks so already-planned hours never show as gaps", () => {
    const p1 = tag("p1", "Trumore");
    const tags = new Map([["p1", p1]]);
    const days = buildDayReviews(
      [
        // Ham oturum projesiz ama 09:00–12:00 plan bloğuyla kaplı; 12:05–12:30 dışarıda kalıyor.
        win("2026-12-17T09:00:00+03:00", "2026-12-17T12:30:00+03:00", "Antigravity", "Kod"),
      ],
      [],
      tags,
      new Set(),
      [plan("pb1", "2026-12-17T09:00:00+03:00", "2026-12-17T12:00:00+03:00", "p1")],
    );
    expect(days).toHaveLength(1);
    expect(days[0].assignedBlocks).toHaveLength(1);
    expect(days[0].gaps).toHaveLength(1);
    expect(days[0].gaps[0].seconds).toBe(30 * 60);
    expect(days[0].gaps[0].likely).toBe("p1");
  });
});
