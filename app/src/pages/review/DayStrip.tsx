import { useMemo } from "react";
import { formatDuration, NO_PROJECT, type Bucket, type Tag, type WorkBlock } from "../../api";
import { HATCH } from "../../components/calendar/grid";
import { formatTime, isoDate, parseIsoDate, today } from "../../lib/dates";
import { tagColor } from "../../lib/tags";
import type { TimeSlot } from "./context";

type DayLane = {
  day: string;
  label: string;
  startMs: number;
  endMs: number;
  blocks: { start: number; end: number; project: Tag | null; label: string }[];
  totalSeconds: number;
};

/**
 * Günün (veya dönemin) genel resmi: üstte proje dağılım çubuğu, altta saatlik zaman şeridi.
 * Alttaki listede bir satırın üzerine gelindiğinde o uygulamanın geçtiği saat aralıkları
 * zaman şeridinde vurgulanır.
 */
export function DayStrip({
  days,
  totalSeconds,
  unassignedSeconds,
  projectBuckets,
  blocks,
  tags,
  highlightedSlots,
}: {
  days: number;
  totalSeconds: number;
  unassignedSeconds: number;
  projectBuckets: Bucket[];
  blocks: WorkBlock[];
  tags: Map<string, Tag>;
  highlightedSlots: TimeSlot[];
}) {
  const assignedBuckets = useMemo(() => {
    return projectBuckets
      .filter((b) => b.id && b.id !== NO_PROJECT && b.seconds > 0)
      .sort((a, b) => b.seconds - a.seconds);
  }, [projectBuckets]);

  const assignedTotal = assignedBuckets.reduce((a, b) => a + b.seconds, 0);
  const barTotal = Math.max(totalSeconds, assignedTotal + unassignedSeconds);
  const assignedPct = barTotal > 0 ? Math.round((Math.max(0, barTotal - unassignedSeconds) / barTotal) * 100) : 0;

  // Gün bazlı zaman şeritleri (tek günde o gün, çok günde etkinlik olan son 7 gün).
  const lanes = useMemo<DayLane[]>(() => {
    const byDay = new Map<string, WorkBlock[]>();
    for (const b of blocks) {
      const s = +new Date(b.start);
      const e = +new Date(b.end);
      if (!(e > s)) continue;
      const day = isoDate(new Date(s));
      const list = byDay.get(day);
      if (list) list.push(b);
      else byDay.set(day, [b]);
    }
    const todayIso = isoDate(today());
    const dayKeys = [...byDay.keys()].sort().slice(-7);
    return dayKeys.map((day) => {
      const list = (byDay.get(day) ?? []).sort((a, b) => +new Date(a.start) - +new Date(b.start));
      const d = parseIsoDate(day);
      const day0 = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
      let minH = 9;
      let maxH = 18;
      let secs = 0;
      const mapped = list.map((b) => {
        const s = +new Date(b.start);
        const e = +new Date(b.end);
        secs += b.activeSeconds;
        const sh = new Date(s).getHours();
        const ed = new Date(e);
        const eh = ed.getHours() + (ed.getMinutes() > 0 ? 1 : 0);
        if (sh < minH) minH = sh;
        if (eh > maxH) maxH = Math.min(24, eh);
        const project = b.projectId && b.projectId !== NO_PROJECT ? (tags.get(b.projectId) ?? null) : null;
        const apps = b.topApps
          .slice(0, 2)
          .map((a) => a.appName)
          .join(", ");
        const label = `${formatTime(new Date(s))}–${formatTime(new Date(e))} · ${project?.name ?? "Atanmamış"}${apps ? ` (${apps})` : ""}`;
        return { start: s, end: e, project, label };
      });
      const label =
        day === todayIso
          ? "Bugün"
          : d.toLocaleDateString("tr-TR", { weekday: "short", day: "numeric" }).replace(/\.$/, "");
      return {
        day,
        label,
        startMs: day0 + minH * 3600_000,
        endMs: day0 + Math.max(minH + 1, maxH) * 3600_000,
        blocks: mapped,
        totalSeconds: secs,
      };
    });
  }, [blocks, tags]);

  if (barTotal === 0 && lanes.length === 0) return null;

  const showHoursFor = lanes.length === 1 ? lanes[0] : null;
  const hourTicks = useMemo(() => {
    if (!showHoursFor) return [];
    const startH = new Date(showHoursFor.startMs).getHours();
    const endH = Math.round((showHoursFor.endMs - showHoursFor.startMs) / 3600_000) + startH;
    const step = endH - startH > 12 ? 3 : 2;
    const ticks: { h: number; pct: number }[] = [];
    for (let h = startH; h <= endH; h += step) {
      ticks.push({ h, pct: ((h - startH) / (endH - startH)) * 100 });
    }
    return ticks;
  }, [showHoursFor]);

  return (
    <section aria-label="Günün ve dönemin özeti" className="space-y-3 rounded-2xl border bg-card px-4 py-3.5 shadow-xs">
      {/* 1. Proje dağılımı */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {assignedBuckets.slice(0, 5).map((b) => {
              const t = b.id ? tags.get(b.id) : undefined;
              if (!t) return null;
              return (
                <span key={t.id} className="inline-flex items-center gap-1.5 text-foreground">
                  <i className="size-2 rounded-full" style={{ background: tagColor(t) }} aria-hidden />
                  <span className="font-medium">{t.name}</span>
                  <span className="text-muted-foreground tabular">{formatDuration(b.seconds)}</span>
                </span>
              );
            })}
            {unassignedSeconds > 0 && (
              <span className="inline-flex items-center gap-1.5 text-foreground">
                <i
                  className="size-2 rounded-full border border-muted-foreground/50"
                  style={{ background: HATCH }}
                  aria-hidden
                />
                <span className="font-medium">Atanmamış</span>
                <span className="text-muted-foreground tabular">{formatDuration(unassignedSeconds)}</span>
              </span>
            )}
          </div>
          <span className="text-muted-foreground tabular">
            Toplam <b className="font-semibold text-foreground">{formatDuration(barTotal)}</b> · %{assignedPct} projede
          </span>
        </div>

        {barTotal > 0 && (
          <div className="flex h-2 w-full overflow-hidden rounded-full bg-muted">
            {assignedBuckets.map((b) => {
              const t = b.id ? tags.get(b.id) : undefined;
              if (!t) return null;
              const pct = (b.seconds / barTotal) * 100;
              return (
                <div
                  key={t.id}
                  style={{ width: `${pct}%`, background: tagColor(t) }}
                  title={`${t.name}: ${formatDuration(b.seconds)}`}
                />
              );
            })}
            {unassignedSeconds > 0 && (
              <div
                style={{ width: `${(unassignedSeconds / barTotal) * 100}%`, background: HATCH }}
                title={`Atanmamış: ${formatDuration(unassignedSeconds)}`}
              />
            )}
          </div>
        )}
      </div>

      {/* 2. Saatlik zaman şeridi */}
      {lanes.length > 0 && (
        <div className="space-y-1.5 border-t pt-2.5">
          {lanes.map((lane) => {
            const span = lane.endMs - lane.startMs;
            const hl = highlightedSlots.filter((s) => s.day === lane.day);
            return (
              <div key={lane.day} className="flex items-center gap-2.5">
                {days > 1 && (
                  <span className="w-14 shrink-0 truncate text-[11px] font-medium text-muted-foreground">
                    {lane.label}
                  </span>
                )}
                <div className="relative h-5 flex-1 overflow-hidden rounded-md bg-muted/60">
                  {lane.blocks.map((b, idx) => {
                    const left = Math.max(0, ((b.start - lane.startMs) / span) * 100);
                    const width = Math.max(0.6, ((Math.min(b.end, lane.endMs) - b.start) / span) * 100);
                    return (
                      <div
                        key={idx}
                        title={b.label}
                        className="absolute inset-y-0.5 rounded-[3px] transition-opacity"
                        style={{
                          left: `${left}%`,
                          width: `${width}%`,
                          background: b.project ? tagColor(b.project) : HATCH,
                          border: b.project
                            ? undefined
                            : "1px solid color-mix(in srgb, var(--muted-foreground) 35%, transparent)",
                          opacity: highlightedSlots.length > 0 ? 0.45 : 0.9,
                        }}
                      />
                    );
                  })}
                  {hl.map((s, idx) => {
                    const left = Math.max(0, ((s.start - lane.startMs) / span) * 100);
                    const width = Math.max(1.2, ((Math.min(s.end, lane.endMs) - s.start) / span) * 100);
                    return (
                      <div
                        key={`hl-${idx}`}
                        className="pointer-events-none absolute inset-y-0 z-10 rounded-[3px] bg-primary/85 ring-2 ring-primary/40"
                        style={{ left: `${left}%`, width: `${width}%` }}
                      />
                    );
                  })}
                </div>
                {days > 1 && (
                  <span className="w-12 shrink-0 text-right text-[11px] text-muted-foreground tabular">
                    {formatDuration(lane.totalSeconds)}
                  </span>
                )}
              </div>
            );
          })}
          {showHoursFor && hourTicks.length > 0 && (
            <div className="relative h-3.5 text-[10px] text-muted-foreground tabular">
              {hourTicks.map(({ h, pct }) => (
                <span
                  key={h}
                  className="absolute -translate-x-1/2 first:translate-x-0 last:-translate-x-full"
                  style={{ left: `${pct}%` }}
                >
                  {String(h).padStart(2, "0")}:00
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
