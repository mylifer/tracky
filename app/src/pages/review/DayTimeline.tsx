import { useMemo } from "react";
import { formatDuration, NO_PROJECT, type Tag } from "../../api";
import { HATCH } from "../../components/calendar/grid";
import { formatTime } from "../../lib/dates";
import { tagColor } from "../../lib/tags";
import { cn } from "../../lib/utils";
import type { DayReview } from "./gaps";

/**
 * Sol bölme: seçili günün dikey saat şeridi.
 * Atanmış bloklar proje rengiyle, atanmamış boşluklar tıklanabilir kesikli kutular olarak görünür.
 * Boşluk atandığında (`optimistic`) anında o projenin rengine boyanır.
 */
export function DayTimeline({
  day,
  selectedGapId,
  optimistic,
  tags,
  onSelectGap,
}: {
  day: DayReview;
  selectedGapId: string | null;
  /** İyimser boyama: gap.id -> projectId (ya da NO_PROJECT). */
  optimistic: Map<string, string>;
  tags: Map<string, Tag>;
  onSelectGap: (gapId: string) => void;
}) {
  const span = Math.max(3600_000, day.endMs - day.startMs);
  const startHour = new Date(day.startMs).getHours();
  const totalHours = Math.max(2, Math.round(span / 3600_000));
  const step = totalHours > 12 ? 3 : 2;

  const ticks = useMemo(() => {
    const out: { h: number; pct: number }[] = [];
    for (let i = 0; i <= totalHours; i += step) {
      out.push({ h: startHour + i, pct: (i / totalHours) * 100 });
    }
    return out;
  }, [startHour, totalHours, step]);

  const remainingGaps = day.gaps.filter((g) => !optimistic.has(g.id)).length;
  const heightPx = Math.max(360, Math.min(540, totalHours * 42));

  return (
    <section
      aria-label={`${day.label} dikey zaman şeridi`}
      className="flex flex-col rounded-2xl border bg-card p-3.5 shadow-xs"
    >
      <div className="mb-3 flex items-center justify-between gap-2 text-xs">
        <span className="truncate font-semibold">{day.label}</span>
        <span className="shrink-0 text-muted-foreground tabular">
          {remainingGaps > 0 ? `${remainingGaps} boşluk` : "Temiz ✓"}
        </span>
      </div>

      <div className="relative pl-11" style={{ height: `${heightPx}px` }}>
        {ticks.map(({ h, pct }) => (
          <div
            key={h}
            className="pointer-events-none absolute right-0 left-0 flex items-center"
            style={{ top: `${pct}%` }}
          >
            <span className="w-10 -translate-y-1/2 font-mono text-[10.5px] text-muted-foreground tabular">
              {String(h).padStart(2, "0")}:00
            </span>
            <div className="flex-1 border-t border-border/60" />
          </div>
        ))}

        {/* Atanmış / planlanmış proje blokları */}
        {day.assignedBlocks.map((b) => {
          const topPx = Math.max(0, ((b.start - day.startMs) / span) * heightPx);
          const rawH = ((Math.min(b.end, day.endMs) - b.start) / span) * heightPx;
          const hPx = Math.max(14, rawH - 2);
          const color = tagColor(b.project);
          return (
            <div
              key={b.id}
              title={b.tooltip}
              className="absolute right-0.5 left-11 flex items-center justify-between gap-1.5 overflow-hidden rounded-md px-2 text-[11px] font-medium"
              style={{
                top: `${topPx}px`,
                height: `${hPx}px`,
                background: `color-mix(in srgb, ${color} 18%, var(--card))`,
                borderLeft: `3px solid ${color}`,
              }}
            >
              <span className="truncate text-foreground/90">{b.project.name}</span>
              {hPx >= 18 && (
                <span className="shrink-0 text-[10.5px] text-muted-foreground tabular">
                  {formatDuration(b.seconds)}
                </span>
              )}
            </div>
          );
        })}

        {/* Atanmamış ilişkili boşluklar (veya iyimser olarak yeni boyananlar) */}
        {day.gaps.map((g) => {
          const topPx = Math.max(0, ((g.start - day.startMs) / span) * heightPx);
          const rawH = ((Math.min(g.end, day.endMs) - g.start) / span) * heightPx;
          const hPx = Math.max(18, rawH - 2);
          const paintedId = optimistic.get(g.id);
          if (paintedId) {
            const p = paintedId !== NO_PROJECT ? tags.get(paintedId) : undefined;
            const color = p ? tagColor(p) : "var(--muted-foreground)";
            return (
              <div
                key={g.id}
                className="absolute right-0.5 left-11 flex items-center justify-between gap-1.5 overflow-hidden rounded-md px-2 text-[11px] font-medium transition-all duration-300"
                style={{
                  top: `${topPx}px`,
                  height: `${hPx}px`,
                  background: `color-mix(in srgb, ${color} 20%, var(--card))`,
                  borderLeft: `3px solid ${color}`,
                }}
              >
                <span className="truncate text-foreground/90">{p ? p.name : "İş dışı"}</span>
                <span className="shrink-0 text-[10.5px] text-muted-foreground tabular">
                  {formatDuration(g.seconds)}
                </span>
              </div>
            );
          }

          const selected = g.id === selectedGapId;
          const timeRange = `${formatTime(new Date(g.start))}–${formatTime(new Date(g.end))}`;
          return (
            <button
              key={g.id}
              type="button"
              onClick={() => onSelectGap(g.id)}
              aria-pressed={selected}
              title={`${timeRange} · ${formatDuration(g.seconds)} atanmamış (${g.apps.map((a) => a.label).join(", ")})`}
              className={cn(
                "absolute right-0.5 left-11 z-10 flex items-center justify-between gap-1.5 overflow-hidden rounded-md px-2 text-left text-[11px] font-semibold transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                selected
                  ? "border-2 border-primary text-foreground ring-2 ring-primary/25"
                  : "border border-dashed border-muted-foreground/70 text-foreground/85 hover:border-primary",
              )}
              style={{
                top: `${topPx}px`,
                height: `${hPx}px`,
                background: `${HATCH}, var(--card)`,
              }}
            >
              <span className="truncate tabular">? {timeRange}</span>
              <span className="shrink-0 text-[10.5px] tabular">{formatDuration(g.seconds)}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
