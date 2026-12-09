import { useMemo } from "react";
import { Activity, Sparkles, TrendingDown, TrendingUp } from "lucide-react";
import { formatDuration, type Tag, type TrendSeries } from "../api";
import { formatDate, parseIsoDate } from "../lib/dates";
import { formatHours } from "../lib/insights";
import { cn } from "../lib/utils";
import { computeWeeklyTempo } from "../lib/weeklyTempo";

/**
 * Haftalık Tempo & Akıllı İçgörüler kartı:
 * - Tam mod (`Trends.tsx`): son haftaların toplam çubuk grafiği, ortalama çizgisi, süren haftanın
 *   tahmini uzantısı ve otomatik içgörü maddeleri.
 * - Kompakt mod (`Today.tsx`): tek satırlık tempo özeti + mini kıvılcım çubukları.
 */
export function WeeklyTempoCard({
  periods,
  series,
  projectSeries,
  tags,
  asHours = false,
  compact = false,
}: {
  periods: string[];
  series: TrendSeries[];
  projectSeries?: TrendSeries[];
  tags: Map<string, Tag>;
  asHours?: boolean;
  compact?: boolean;
}) {
  const tempo = useMemo(
    () => computeWeeklyTempo(periods, series, tags, new Date(), asHours, projectSeries ?? series),
    [periods, series, projectSeries, tags, asHours],
  );

  if (!tempo) return null;

  const fmt = (secs: number) => (asHours ? formatHours(secs / 3600) : formatDuration(secs));
  const Icon = tempo.status === "ahead" ? TrendingUp : tempo.status === "behind" ? TrendingDown : Activity;
  const toneText =
    tempo.status === "ahead"
      ? "text-emerald-600 dark:text-emerald-400"
      : tempo.status === "behind"
        ? "text-amber-600 dark:text-amber-400"
        : "text-brand";
  const toneBadge =
    tempo.status === "ahead"
      ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
      : tempo.status === "behind"
        ? "bg-amber-500/12 text-amber-700 dark:text-amber-300"
        : "bg-brand/12 text-brand";
  const toneBar = tempo.status === "ahead" ? "bg-emerald-500" : tempo.status === "behind" ? "bg-amber-500" : "bg-brand";

  const maxVal = Math.max(1, ...tempo.totals, tempo.averageSeconds, tempo.progress < 0.98 ? tempo.projectedSeconds : 0);
  const avgPct = Math.min(96, Math.max(4, (tempo.averageSeconds / maxVal) * 100));

  if (compact) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card/85 px-4 py-2.5 text-xs shadow-xs">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className={cn("flex size-7 shrink-0 items-center justify-center rounded-lg", toneBadge)}>
            <Icon className="size-3.5" />
          </span>
          <div className="min-w-0">
            <div className="truncate font-medium text-foreground">{tempo.headline}</div>
            {tempo.insights.length > 0 && (
              <div className="truncate text-[11px] text-muted-foreground">{tempo.insights.join(" · ")}</div>
            )}
          </div>
        </div>
        <div
          className="relative flex h-8 w-28 shrink-0 items-end gap-1"
          title={`Son ${tempo.periods.length} hafta · Ort. ${fmt(tempo.averageSeconds)}`}
        >
          <div
            className="pointer-events-none absolute inset-x-0 border-t border-dashed border-muted-foreground/45"
            style={{ bottom: `${avgPct}%` }}
          />
          {tempo.totals.map((secs, i) => {
            const isCur = i === tempo.totals.length - 1;
            const h = secs > 0 ? Math.max(10, (secs / maxVal) * 100) : 3;
            return (
              <div
                key={tempo.periods[i]}
                className={cn("flex-1 rounded-t-[2px] transition-all", isCur ? toneBar : "bg-muted-foreground/25")}
                style={{ height: `${h}%` }}
              />
            );
          })}
        </div>
      </div>
    );
  }

  const badgeText =
    tempo.status === "ahead"
      ? `+${fmt(tempo.deltaSeconds)} · %${Math.abs(tempo.deltaPct)} önde`
      : tempo.status === "behind"
        ? `-${fmt(Math.abs(tempo.deltaSeconds))} · %${Math.abs(tempo.deltaPct)} sakin`
        : "Ortalamayla dengede";

  return (
    <section className="space-y-3 rounded-xl border bg-card p-4 shadow-xs">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
            <Icon className={cn("size-3.5", toneText)} />
            <span>Haftalık Tempo</span>
          </div>
          <h2 className="text-sm font-semibold tracking-tight text-foreground">{tempo.headline}</h2>
        </div>
        <span className={cn("shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium tabular", toneBadge)}>
          {badgeText}
        </span>
      </div>

      {/* Haftalık toplam çubuk grafiği + ortalama çizgisi + süren hafta tahmini */}
      <div className="space-y-1">
        <div className="relative flex h-20 items-end gap-1.5 pt-2">
          <div
            className="pointer-events-none absolute inset-x-0 z-10 border-t border-dashed border-muted-foreground/45"
            style={{ bottom: `${avgPct}%` }}
          >
            <span className="absolute -top-4 right-0 rounded bg-card/90 px-1 text-[10px] text-muted-foreground tabular">
              ort. {fmt(tempo.averageSeconds)}
            </span>
          </div>
          {tempo.totals.map((secs, i) => {
            const isCur = i === tempo.totals.length - 1;
            const periodLabel = isCur ? "Bu hafta" : formatDate(parseIsoDate(tempo.periods[i].slice(0, 10)));
            const actualPct = secs > 0 ? Math.max(6, (secs / maxVal) * 100) : 2;
            const projPct =
              isCur && tempo.progress < 0.98 && tempo.projectedSeconds > secs
                ? Math.min(100, (tempo.projectedSeconds / maxVal) * 100)
                : 0;
            const tip = isCur
              ? `${periodLabel}: ${fmt(secs)}${projPct ? ` (tahmin ~${fmt(tempo.projectedSeconds)})` : ""}`
              : `${periodLabel}: ${fmt(secs)}`;
            return (
              <div key={tempo.periods[i]} title={tip} className="relative flex h-full flex-1 items-end">
                {projPct > 0 && (
                  <div
                    className={cn("absolute inset-x-0 bottom-0 rounded-t-[3px] opacity-25", toneBar)}
                    style={{ height: `${projPct}%` }}
                  />
                )}
                <div
                  className={cn(
                    "relative w-full rounded-t-[3px] transition-all",
                    isCur ? toneBar : "bg-muted-foreground/25 hover:bg-muted-foreground/40",
                  )}
                  style={{ height: `${actualPct}%` }}
                />
              </div>
            );
          })}
        </div>
        <div className="flex justify-between text-[10px] text-muted-foreground tabular">
          <span>{formatDate(parseIsoDate(tempo.periods[0].slice(0, 10)))}</span>
          <span>Bu hafta ({fmt(tempo.currentSeconds)})</span>
        </div>
      </div>

      {/* Akıllı içgörüler */}
      {tempo.insights.length > 0 && (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {tempo.insights.map((text) => (
            <span
              key={text}
              className="inline-flex items-center gap-1.5 rounded-md bg-muted/60 px-2.5 py-1 text-[11px] text-foreground/90"
            >
              <Sparkles className="size-3 shrink-0 text-brand" />
              <span>{text}</span>
            </span>
          ))}
        </div>
      )}
    </section>
  );
}
