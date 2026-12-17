import { useMemo } from "react";
import { Activity, TrendingDown, TrendingUp } from "lucide-react";
import { formatDuration, type Tag, type TrendSeries } from "../api";
import { formatHours } from "../lib/insights";
import { useAnimatedNumber } from "../lib/motion";
import { cn } from "../lib/utils";
import { computeWeeklyTempo } from "../lib/weeklyTempo";

/**
 * Haftalık Tempo (Alternatif 5):
 * - Tam mod (`Trends.tsx`): 3 net sayı kartı (Bu hafta / Normalde bu güne kadar / Tempo farkı)
 *   ve altında "Bu fark hangi projelerden geliyor?" proje katkı dökümü.
 * - Kompakt mod (`Today.tsx`): aynı 3 rakam + en çok katkı veren proje tek satırda.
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
  const animCur = useAnimatedNumber(tempo?.currentSeconds ?? 0);
  const animExp = useAnimatedNumber(tempo?.expectedByNowSeconds ?? 0);
  const animDelta = useAnimatedNumber(tempo?.deltaSeconds ?? 0);

  if (!tempo) return null;

  const fmt = (secs: number) => (asHours ? formatHours(Math.abs(secs) / 3600) : formatDuration(Math.abs(secs)));
  const fmtSigned = (secs: number) =>
    secs >= 60 ? `+${fmt(secs)}` : secs <= -60 ? `-${fmt(secs)}` : asHours ? "0 sa" : "0dk";

  const Icon = tempo.status === "ahead" ? TrendingUp : tempo.status === "behind" ? TrendingDown : Activity;
  const toneText =
    tempo.status === "ahead"
      ? "text-emerald-600 dark:text-emerald-400"
      : tempo.status === "behind"
        ? "text-amber-600 dark:text-amber-400"
        : "text-brand-ink dark:text-brand-1";
  const toneIcon =
    tempo.status === "ahead"
      ? "text-emerald-600 dark:text-emerald-400"
      : tempo.status === "behind"
        ? "text-amber-600 dark:text-amber-400"
        : "text-brand-2";
  const toneBadge =
    tempo.status === "ahead"
      ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
      : tempo.status === "behind"
        ? "bg-amber-500/12 text-amber-700 dark:text-amber-300"
        : "bg-brand-soft text-brand-ink dark:text-brand-1";
  const toneCard =
    tempo.status === "ahead"
      ? "border-emerald-500/40 bg-emerald-500/8"
      : tempo.status === "behind"
        ? "border-amber-500/40 bg-amber-500/8"
        : "border-brand-2/35 bg-brand-soft";

  const statusWord = tempo.status === "ahead" ? "önde" : tempo.status === "behind" ? "sakin" : "dengede";

  if (compact) {
    const topProj = tempo.projectDeltas[0];
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card/85 px-4 py-2.5 text-xs shadow-xs">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className={cn("flex size-7 shrink-0 items-center justify-center rounded-lg", toneBadge)}>
            <Icon className="size-3.5" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="font-semibold text-foreground tabular">
                Bu hafta ({tempo.dayLabel}): {fmt(tempo.currentSeconds)}
              </span>
              <span className="text-muted-foreground tabular">· Normalde: {fmt(tempo.expectedByNowSeconds)}</span>
            </div>
            <div className="truncate text-[11px] text-muted-foreground">
              {tempo.progress < 0.98 && tempo.currentSeconds > 0
                ? `Hafta tahmini ~${fmt(tempo.projectedSeconds)} (ort. ${fmt(tempo.averageSeconds)})`
                : `Son ${tempo.completedWeeks} hafta ort. ${fmt(tempo.averageSeconds)}`}
              {topProj && Math.abs(topProj.deltaSeconds) >= 15 * 60
                ? ` · ${topProj.name} (${fmtSigned(topProj.deltaSeconds)})`
                : ""}
            </div>
          </div>
        </div>
        <span className={cn("shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold tabular", toneBadge)}>
          {tempo.status === "steady"
            ? `Dengede (${fmtSigned(tempo.deltaSeconds)})`
            : `${fmtSigned(tempo.deltaSeconds)} · %${Math.abs(tempo.deltaPct)} ${statusWord}`}
        </span>
      </div>
    );
  }

  const maxDiff = Math.max(3600, ...tempo.projectDeltas.map((p) => Math.abs(p.deltaSeconds)));

  return (
    <section className="space-y-4 rounded-xl border bg-card p-4 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Icon className={cn("size-4", toneIcon)} />
          <span>Haftalık Tempo</span>
          <span className="font-normal text-muted-foreground">
            · Son {tempo.completedWeeks} hafta ortalamasına göre
          </span>
        </div>
        <span className={cn("shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold tabular", toneBadge)}>
          {tempo.status === "steady"
            ? `Dengede (${fmtSigned(tempo.deltaSeconds)})`
            : `${fmtSigned(tempo.deltaSeconds)} · %${Math.abs(tempo.deltaPct)} ${statusWord}`}
        </span>
      </div>

      {/* 3 Net Sayı Kartı */}
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <div className="rounded-lg border bg-background/60 p-3">
          <div className="text-[11px] text-muted-foreground">Bu hafta ({tempo.dayLabel} itibarıyla)</div>
          <div className="mt-1 text-xl font-bold tracking-tight tabular">{fmt(Math.round(animCur))}</div>
          <div className="mt-1 text-[11px] text-muted-foreground tabular">
            {tempo.progress < 0.98
              ? tempo.currentSeconds > 0
                ? `Hafta sonu tahmini ~${fmt(tempo.projectedSeconds)}`
                : "Bu hafta henüz kayıt yok"
              : tempo.isRecord
                ? `Son ${tempo.completedWeeks} haftanın rekoru`
                : "Hafta tamamlandı"}
          </div>
        </div>

        <div className="rounded-lg border bg-background/60 p-3">
          <div className="text-[11px] text-muted-foreground">Normalde {tempo.dayLabel} itibarıyla</div>
          <div className="mt-1 text-xl font-bold tracking-tight tabular">{fmt(Math.round(animExp))}</div>
          <div className="mt-1 text-[11px] text-muted-foreground tabular">
            Haftalık ortalaman {fmt(tempo.averageSeconds)}/hf
          </div>
        </div>

        <div className={cn("rounded-lg border p-3", toneCard)}>
          <div className={cn("text-[11px] font-medium", toneText)}>Tempo farkı</div>
          <div className={cn("mt-1 text-xl font-bold tracking-tight tabular", toneText)}>
            {fmtSigned(Math.round(animDelta))}
          </div>
          <div className={cn("mt-1 text-[11px] font-medium", toneText)}>
            {tempo.status === "steady"
              ? "Kendi normal ritminde"
              : `Ortalamana göre %${Math.abs(tempo.deltaPct)} ${statusWord}`}
          </div>
        </div>
      </div>

      {/* Proje Katkı Dökümü */}
      {tempo.projectDeltas.length > 0 && (
        <div className="space-y-2 border-t border-border/60 pt-3">
          <div className="text-[11px] font-medium text-muted-foreground">Bu fark hangi projelerden geliyor?</div>
          <div className="space-y-1.5">
            {tempo.projectDeltas.map((p) => {
              const pos = p.deltaSeconds >= 0;
              const widthPct = Math.max(4, (Math.abs(p.deltaSeconds) / maxDiff) * 100);
              return (
                <div
                  key={p.id}
                  title={`${p.name}: bu hafta ${fmt(p.currentSeconds)} · normalde ${fmt(p.expectedSeconds)}`}
                  className="grid grid-cols-[minmax(0,130px)_1fr_76px] items-center gap-3 text-xs"
                >
                  <div className="flex min-w-0 items-center gap-2 font-medium">
                    <i className="size-2 shrink-0 rounded-full" style={{ background: `var(--c${p.color})` }} />
                    <span className="truncate">{p.name}</span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn(
                        "bar-grow-x h-full rounded-full transition-[width] duration-500 ease-[var(--ease-out-expo)]",
                        pos ? "bg-emerald-500" : "bg-amber-500",
                      )}
                      style={{ width: `${widthPct}%` }}
                    />
                  </div>
                  <div
                    className={cn(
                      "text-right font-semibold tabular",
                      pos ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400",
                    )}
                  >
                    {fmtSigned(p.deltaSeconds)}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
