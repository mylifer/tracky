import { describe, expect, it } from "vitest";
import type { Tag, WindowSpan, WorkBlock } from "../../api";
import { buildGroupSlots, findNeighborContext } from "./context";

const tag = (id: string, name: string): Tag => ({
  id,
  name,
  kind: "project",
  color: 0,
});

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

describe("review context", () => {
  it("merges close unassigned windows into chronological slots and skips assigned ones", () => {
    const slots = buildGroupSlots([
      win("2026-12-17T09:00:00+03:00", "2026-12-17T09:10:00+03:00", "app.a", "Sekme 1"),
      // 3 dk boşluk -> birleşmeli
      win("2026-12-17T09:13:00+03:00", "2026-12-17T09:20:00+03:00", "app.a", "Sekme 2"),
      // atanmış pencere -> atlanmalı
      win("2026-12-17T09:21:00+03:00", "2026-12-17T09:30:00+03:00", "app.a", "Atanmış", { projectId: "p1" }),
      // 20 dk sonra -> ayrı aralık
      win("2026-12-17T09:40:00+03:00", "2026-12-17T09:45:00+03:00", "app.a", "Sekme 3"),
    ]);
    const list = slots.get("app:app.a") ?? [];
    expect(list).toHaveLength(2);
    expect(list[0].seconds).toBe(1020); // 10dk + 7dk
    expect(list[1].seconds).toBe(300); // 5dk
  });

  it("finds surrounding before/after project blocks within 45 min", () => {
    const p1 = tag("p1", "Trumore");
    const p2 = tag("p2", "Portal");
    const tags = new Map([
      ["p1", p1],
      ["p2", p2],
    ]);
    const slots = buildGroupSlots([
      win("2026-12-17T10:05:00+03:00", "2026-12-17T10:20:00+03:00", "com.apple.Safari", "Docs", {
        domain: "github.com",
      }),
    ]).get("site:github.com")!;
    const blocks = [
      blk("2026-12-17T09:00:00+03:00", "2026-12-17T10:00:00+03:00", "p1"),
      blk("2026-12-17T10:25:00+03:00", "2026-12-17T11:30:00+03:00", "p2"),
    ];
    const ctx = findNeighborContext(slots, blocks, tags);
    expect(ctx.before?.name).toBe("Trumore");
    expect(ctx.after?.name).toBe("Portal");
  });
});
