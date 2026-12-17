import { describe, expect, it } from "vitest";
import { NO_PROJECT, type Tag, type WindowSpan, type WorkBlock } from "../../api";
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

describe("buildDayReviews", () => {
  it("groups close unassigned windows into a chronological gap with before/after project context", () => {
    const p1 = tag("p1", "Trumore");
    const p2 = tag("p2", "Portal");
    const tags = new Map([
      ["p1", p1],
      ["p2", p2],
    ]);
    const days = buildDayReviews(
      [
        win("2026-12-17T09:00:00+03:00", "2026-12-17T10:30:00+03:00", "VSCode", "trumore", { projectId: "p1" }),
        win("2026-12-17T10:32:00+03:00", "2026-12-17T10:50:00+03:00", "Safari", "Todoist", { domain: "todoist.com" }),
        win("2026-12-17T10:52:00+03:00", "2026-12-17T11:00:00+03:00", "Claude", "API yardım"),
        // NO_PROJECT ("İş dışı") boşluk sayılmamalı
        win("2026-12-17T12:00:00+03:00", "2026-12-17T12:15:00+03:00", "Mail", "Kişisel", { projectId: NO_PROJECT }),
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
  });
});
