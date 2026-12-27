import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Combine,
  Layers,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import { api, formatDuration, type MicroProject, type PlanBlock, type Tag, type TimesheetEntry } from "../api";
import {
  addDays,
  addMonths,
  daysBetween,
  formatDate,
  formatTime,
  parseIsoDate,
  startOfMonth,
  startOfWeek,
  today,
} from "../lib/dates";
import { friendlyError, notifyChanged, toast, useChanged } from "../lib/feedback";
import { customLabel, periodRanges, periodWord, startedBefore, timesheetRows, type Period } from "../lib/insights";
import {
  aggregateMicroProjects,
  analyzeMicroProjects,
  applyAbsorbSuggestion,
  applyAllSmartRecommendations,
  buildMicroSeries,
  extractKeywordForBlock,
  mergeMicroKeywords,
  mergeSuggestionsIntoExisting,
  mergeSuggestionsIntoNew,
  planAutoMicroMaintenance,
  type MatchedBlock,
  type MicroGranularity,
  type MicroSeriesRow,
  type MicroSuggestion,
  type SmartAbsorbSuggestion,
  type SmartMicroAnalysis,
} from "../lib/microProjects";
import { useAnimatedNumber } from "../lib/motion";
import { cn } from "../lib/utils";
import { StackedBars } from "./charts";
import { ErrorText } from "./settings";
import { assignSuggestedBlocks, BlockSuggestionList, useDismissedBlocks } from "./BlockSuggestions";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";

const COLORS = [1, 2, 3, 4, 5, 6, 7, 8] as const;

function nextMicroColor(items: MicroProject[]): number {
  const counts = new Map<number, number>();
  for (const c of COLORS) counts.set(c, 0);
  for (const m of items) counts.set(m.color, (counts.get(m.color) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => a[1] - b[1])[0]?.[0] ?? 1;
}

function parseKeywords(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const EMPTY_ANALYSIS: SmartMicroAnalysis = {
  existingMerges: [],
  absorbSuggestions: [],
  newClusters: [],
  unassignedTransfers: [],
};

function useMicroProjectData(projectId: string, projectName: string, period: Period, includeSuggestions: boolean) {
  const [items, setItems] = useState<MicroProject[]>([]);
  const [curBlocks, setCurBlocks] = useState<PlanBlock[]>([]);
  const [prevBlocks, setPrevBlocks] = useState<PlanBlock[]>([]);
  const [curTs, setCurTs] = useState<TimesheetEntry[]>([]);
  const [prevTs, setPrevTs] = useState<TimesheetEntry[]>([]);
  const [recentBlocks, setRecentBlocks] = useState<PlanBlock[]>([]);
  const [recentTs, setRecentTs] = useState<TimesheetEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadedProjectId, setLoadedProjectId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  useChanged(() => setVersion((v) => v + 1));

  const ranges = useMemo(() => {
    const now = new Date();
    const { cur, prev, versus } = periodRanges(period, now);
    const curStart = cur.start;
    const rawCurEnd = addDays(cur.start, cur.days);
    // Canlı dönemde (`useInsights` ile birebir aynı) gelecekteki plan blokları ve çizelge satırları sayılmaz.
    const curEnd = curStart <= now && now < rawCurEnd ? now : rawCurEnd;
    const prevStart = prev.start;
    const prevEnd = prev.until ?? addDays(prev.start, prev.days);
    return { curStart, curEnd, curDays: cur.days, prevStart, prevEnd, prevDays: prev.days, versus };
  }, [period, version]);

  useEffect(() => {
    let live = true;
    setLoading(true);
    const start180 = addDays(today(), -180);
    const endTomorrow = addDays(today(), 1);
    const soft = <T,>(p: Promise<T>, fb: T) => p.catch(() => fb);
    Promise.all([
      api.microProjects(),
      api.getPlan(ranges.curStart.toISOString(), ranges.curEnd.toISOString()),
      api.getPlan(ranges.prevStart.toISOString(), ranges.prevEnd.toISOString()),
      soft(timesheetRows(ranges.curStart, ranges.curDays), [] as TimesheetEntry[]),
      soft(timesheetRows(ranges.prevStart, ranges.prevDays), [] as TimesheetEntry[]),
      includeSuggestions
        ? api.getPlan(start180.toISOString(), endTomorrow.toISOString())
        : Promise.resolve([] as PlanBlock[]),
      includeSuggestions
        ? soft(timesheetRows(start180, 181), [] as TimesheetEntry[])
        : Promise.resolve([] as TimesheetEntry[]),
    ]).then(
      ([all, cur, prev, cTs, pTs, rec, recTs]) => {
        if (!live) return;
        setItems(all[projectId] ?? []);
        setCurBlocks(cur);
        setPrevBlocks(prev);
        setCurTs(cTs.filter((e) => startedBefore(e, ranges.curEnd)));
        setPrevTs(pTs.filter((e) => startedBefore(e, ranges.prevEnd)));
        setRecentBlocks(rec);
        setRecentTs(recTs);
        setLoadedProjectId(projectId);
        setLoading(false);
        setError(null);
      },
      (e) => {
        if (!live) return;
        setError(friendlyError(e));
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
  }, [projectId, ranges, includeSuggestions, version]);

  const isCurrentProject = loadedProjectId === projectId;
  const effectiveItems = isCurrentProject ? items : [];
  const effectiveLoading = loading || !isCurrentProject;

  const report = useMemo(
    () =>
      aggregateMicroProjects(
        curBlocks,
        prevBlocks,
        projectId,
        effectiveItems,
        +ranges.curStart,
        +ranges.curEnd,
        +ranges.prevStart,
        +ranges.prevEnd,
        curTs,
        prevTs,
        projectName,
      ),
    [curBlocks, prevBlocks, curTs, prevTs, projectId, projectName, effectiveItems, ranges],
  );

  const analysis = useMemo(
    () =>
      includeSuggestions && isCurrentProject
        ? analyzeMicroProjects(recentBlocks, projectId, effectiveItems, recentTs, projectName)
        : EMPTY_ANALYSIS,
    [includeSuggestions, isCurrentProject, recentBlocks, recentTs, projectId, projectName, effectiveItems],
  );

  const suggestions = analysis.newClusters;

  const save = useCallback(
    async (next: MicroProject[]): Promise<boolean> => {
      setError(null);
      try {
        const all = await api.saveMicroProjects(projectId, next);
        setItems(all[projectId] ?? []);
        setLoadedProjectId(projectId);
        notifyChanged();
        return true;
      } catch (e) {
        setError(friendlyError(e));
        return false;
      }
    },
    [projectId],
  );

  return {
    items: effectiveItems,
    report,
    analysis,
    suggestions,
    loading: effectiveLoading,
    error,
    versus: ranges.versus,
    save,
  };
}

function periodBreakdownPreset(period: Period | undefined): {
  granularity: MicroGranularity;
  span: number;
  anchorMode: "now" | "lastMonth" | "custom";
  focusTotal: boolean;
} {
  if (!period || period === "week") {
    return { granularity: "week", span: 8, anchorMode: "now", focusTotal: false };
  }
  if (period === "month") {
    return { granularity: "month", span: 6, anchorMode: "now", focusTotal: false };
  }
  if (period === "lastMonth") {
    return { granularity: "month", span: 6, anchorMode: "lastMonth", focusTotal: false };
  }
  if (period === "quarter") {
    return { granularity: "month", span: 3, anchorMode: "now", focusTotal: true };
  }
  if (period === "year") {
    return { granularity: "month", span: 12, anchorMode: "now", focusTotal: true };
  }
  // Özel aralık
  const rawS = parseIsoDate(period.start);
  const rawE = parseIsoDate(period.end);
  const [s, e] = rawE < rawS ? [rawE, rawS] : [rawS, rawE];
  const days = Math.max(1, daysBetween(s, e) + 1);
  if (days <= 56) {
    const startWk = startOfWeek(s);
    const endWk = startOfWeek(e);
    const weeks = Math.max(1, Math.min(12, Math.floor(daysBetween(startWk, endWk) / 7) + 1));
    return { granularity: "week", span: weeks, anchorMode: "custom", focusTotal: true };
  }
  const months = Math.max(
    1,
    Math.min(12, (e.getFullYear() - s.getFullYear()) * 12 + (e.getMonth() - s.getMonth()) + 1),
  );
  return { granularity: "month", span: months, anchorMode: "custom", focusTotal: true };
}

/**
 * Seçilen projenin alt projeleri için haftalık veya aylık dağılım:
 * üstteki dönem filtresi (`Bu hafta`, `Bu ay`, `Geçen ay`, `Son 3 ay`, `Son 12 ay`) değiştikçe
 * grafik ve tablo sütunları anında seçilen döneme uyarlanır.
 */
export function MicroProjectsBreakdown({
  project,
  items,
  period,
  onManage,
}: {
  project: Tag;
  items: MicroProject[];
  period?: Period;
  onManage?: () => void;
}) {
  const preset = useMemo(() => periodBreakdownPreset(period), [period]);
  const [granularity, setGranularity] = useState<MicroGranularity>(preset.granularity);
  const [span, setSpan] = useState<number>(preset.span);
  const [manualOverride, setManualOverride] = useState(false);
  const [blocks, setBlocks] = useState<PlanBlock[]>([]);
  const [tsEntries, setTsEntries] = useState<TimesheetEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  useChanged(() => setVersion((v) => v + 1));

  // Üst dönem filtresi değişince grafik ve tablo sütunlarını otomatik eşitle.
  const periodKey = typeof period === "string" ? period : period ? `${period.start}:${period.end}` : "";
  useEffect(() => {
    setGranularity(preset.granularity);
    setSpan(preset.span);
    setManualOverride(false);
  }, [periodKey, preset.granularity, preset.span]);

  const effectiveAnchorMode = manualOverride ? "now" : preset.anchorMode;
  const isLastMonth = effectiveAnchorMode === "lastMonth";
  const isCustom = effectiveAnchorMode === "custom" && typeof period === "object" && period !== null;
  const focusTotal = !manualOverride && preset.focusTotal;
  const customBounds = useMemo(() => {
    if (!isCustom) return null;
    const rawS = parseIsoDate(period.start);
    const rawE = parseIsoDate(period.end);
    const [s, e] = rawE < rawS ? [rawE, rawS] : [rawS, rawE];
    return { start: s, end: e, fromMs: +s, toMs: +addDays(e, 1) };
  }, [isCustom, period]);

  const isPartial = !isLastMonth && (!customBounds || customBounds.end >= today());
  const count = Math.max(1, span);

  const anchorDate = useMemo(() => {
    const now = today();
    if (isLastMonth) return addMonths(startOfMonth(now), -1);
    if (customBounds) return customBounds.end;
    return now;
  }, [isLastMonth, customBounds]);

  useEffect(() => {
    let live = true;
    const now = today();
    const start =
      granularity === "week"
        ? addDays(startOfWeek(anchorDate), -(count - 1) * 7)
        : startOfMonth(addMonths(anchorDate, -(count - 1)));
    const end = isLastMonth ? startOfMonth(now) : customBounds ? addDays(customBounds.end, 1) : addDays(now, 1);
    const days = Math.max(1, daysBetween(start, end));
    setLoading(true);
    Promise.all([
      api.getPlan(start.toISOString(), end.toISOString()),
      timesheetRows(start, days).catch(() => [] as TimesheetEntry[]),
    ]).then(
      ([b, ts]) => {
        if (!live) return;
        setBlocks(b);
        setTsEntries(ts);
        setError(null);
        setLoading(false);
      },
      (e) => {
        if (!live) return;
        setError(friendlyError(e));
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
  }, [project.id, granularity, count, anchorDate, isLastMonth, customBounds, version]);

  const seriesReport = useMemo(
    () =>
      buildMicroSeries(
        blocks,
        tsEntries,
        project.id,
        items,
        granularity,
        count,
        anchorDate,
        project.name,
        isPartial,
        customBounds ? { fromMs: customBounds.fromMs, toMs: customBounds.toMs } : undefined,
      ),
    [blocks, tsEntries, project.id, project.name, items, granularity, count, anchorDate, isPartial, customBounds],
  );

  // Son 3 ay / Son 12 ay / özel aralık seçiliyken satırları dönem toplamına göre sırala.
  const sortedRows = useMemo(() => {
    if (!focusTotal) return seriesReport.rows;
    const named = seriesReport.rows.filter((r) => r.id !== "__other__");
    const other = seriesReport.rows.filter((r) => r.id === "__other__");
    named.sort((a, b) => b.total - a.total || b.current - a.current || a.name.localeCompare(b.name, "tr"));
    return [...named, ...other];
  }, [seriesReport.rows, focusTotal]);

  const currentColLabel = isLastMonth
    ? "Geçen ay"
    : isCustom
      ? granularity === "week"
        ? "Son hafta"
        : "Son ay"
      : granularity === "week"
        ? "Bu hafta"
        : "Bu ay";
  const prevLabel = isLastMonth ? "Önceki ay" : granularity === "week" ? "Geçen hafta" : "Geçen ay";
  const totalColLabel = isCustom
    ? customLabel(period)
    : !manualOverride && period === "quarter"
      ? "Son 3 ay"
      : !manualOverride && period === "year"
        ? "Son 12 ay"
        : `${count} ${granularity === "week" ? "hf" : "ay"} toplam`;
  const primaryLabel = focusTotal ? totalColLabel : currentColLabel;

  const primaryTotal = focusTotal ? seriesReport.grandTotal : seriesReport.currentTotal;
  const animPrimary = useAnimatedNumber(primaryTotal);
  const animGrand = useAnimatedNumber(seriesReport.grandTotal);
  const topRow = focusTotal
    ? (sortedRows.find((r) => r.id !== "__other__" && r.total > 0) ?? sortedRows[0])
    : (sortedRows.find((r) => r.id !== "__other__" && r.current > 0) ?? sortedRows[0]);
  const topVal = topRow ? (focusTotal ? topRow.total : topRow.current) : 0;
  const diff = seriesReport.currentTotal - seriesReport.previousTotal;
  const maxVal = useMemo(() => Math.max(1, ...sortedRows.flatMap((r) => r.values)), [sortedRows]);
  const chartSeries = useMemo(
    () =>
      sortedRows.filter((r) => r.total > 0).map((r) => ({ key: r.id, name: r.name, color: r.color, values: r.values })),
    [sortedRows],
  );
  const spanOptions = granularity === "week" ? [8, 12] : [3, 6, 12];

  return (
    <section className="space-y-4 rounded-xl border bg-card p-4 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold">
          <Layers className="size-3.5 text-primary" />
          <span>{project.name} · Alt proje zaman dağılımı</span>
          <span className="font-normal text-muted-foreground">
            ({isPartial ? `${currentColLabel.toLocaleLowerCase("tr")} dahil` : primaryLabel.toLocaleLowerCase("tr")})
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Tabs
            value={granularity}
            onValueChange={(v) => {
              const g = v as MicroGranularity;
              setManualOverride(true);
              setGranularity(g);
              setSpan(g === "week" ? 8 : 6);
            }}
          >
            <TabsList className="h-7" aria-label="Dönem türü">
              <TabsTrigger value="week" className="px-2.5 text-[11px]">
                Haftalık
              </TabsTrigger>
              <TabsTrigger value="month" className="px-2.5 text-[11px]">
                Aylık
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <Tabs
            value={String(spanOptions.includes(count) ? count : spanOptions[0])}
            onValueChange={(v) => {
              setManualOverride(true);
              setSpan(Number(v));
            }}
          >
            <TabsList className="h-7" aria-label="Süre aralığı">
              {spanOptions.map((opt) => (
                <TabsTrigger key={opt} value={String(opt)} className="px-2 text-[11px]">
                  {opt} {granularity === "week" ? "hf" : "ay"}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {onManage && (
            <Button variant="outline" size="sm" className="h-7 px-2.5 text-[11px]" onClick={onManage}>
              Yönet
              <ChevronRight className="size-3" />
            </Button>
          )}
        </div>
      </div>

      <ErrorText>{error}</ErrorText>

      {/* 3 Özet Kart: Seçili dönem, En yoğun alt proje, Dönem toplamı / güncel kıyas */}
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <div className="rounded-lg border bg-background/60 p-3">
          <div className="text-[11px] text-muted-foreground">
            {primaryLabel}
            {isPartial && !focusTotal ? " (güncel)" : ""}
          </div>
          <div className="mt-1 text-xl font-bold tracking-tight tabular">{formatDuration(Math.round(animPrimary))}</div>
          <div className="mt-1 text-[11px] text-muted-foreground tabular">
            {focusTotal ? (
              `${currentColLabel}: ${formatDuration(seriesReport.currentTotal)}`
            ) : seriesReport.previousTotal > 0 ? (
              <>
                {prevLabel}: {formatDuration(seriesReport.previousTotal)}{" "}
                <span
                  className={
                    diff >= 0 ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400"
                  }
                >
                  ({diff >= 0 ? "+" : "−"}
                  {formatDuration(Math.abs(diff))})
                </span>
              </>
            ) : (
              `${prevLabel} kayıt yok`
            )}
          </div>
        </div>

        <div className="rounded-lg border bg-background/60 p-3">
          <div className="text-[11px] text-muted-foreground">{primaryLabel} en yoğun alt proje</div>
          {topRow && topVal > 0 ? (
            <>
              <div className="mt-1 flex items-center gap-2 text-base font-bold tracking-tight">
                <i className="size-2.5 shrink-0 rounded-full" style={{ background: topRow.color }} />
                <span className="truncate">{topRow.name}</span>
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground tabular">
                {formatDuration(topVal)}
                {primaryTotal > 0
                  ? ` · ${primaryLabel.toLocaleLowerCase("tr")} payı %${Math.round((topVal / primaryTotal) * 100)}`
                  : ""}
              </div>
            </>
          ) : (
            <>
              <div className="mt-1 text-base font-semibold text-muted-foreground">—</div>
              <div className="mt-1 text-[11px] text-muted-foreground">{primaryLabel} kayıtlı blok yok</div>
            </>
          )}
        </div>

        <div className="rounded-lg border bg-background/60 p-3">
          <div className="text-[11px] text-muted-foreground">
            {focusTotal ? `${currentColLabel}${isPartial ? " (güncel)" : ""}` : totalColLabel}
          </div>
          <div className="mt-1 text-xl font-bold tracking-tight tabular">
            {formatDuration(Math.round(focusTotal ? seriesReport.currentTotal : animGrand))}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground tabular">{items.length} tanımlı alt proje</div>
        </div>
      </div>

      {/* Yığılmış Dönem Grafiği */}
      {loading && seriesReport.grandTotal === 0 ? (
        <div className="skeleton h-44 rounded-lg" />
      ) : chartSeries.length > 0 ? (
        <div className="space-y-1.5">
          <StackedBars
            labels={seriesReport.buckets.map((b) => b.label)}
            tipLabels={seriesReport.buckets.map((b) => b.tipLabel)}
            series={chartSeries}
            height={176}
            partial={isPartial}
          />
          <p className="text-[11px] text-muted-foreground">
            {isPartial
              ? `Soluk son sütun süren ${granularity === "week" ? "güncel haftayı" : "güncel ayı"} gösterir; üzerine gelerek alt proje dökümünü görebilirsin.`
              : "Sütunların üzerine gelerek ilgili dönemin alt proje dökümünü görebilirsin."}
          </p>
        </div>
      ) : (
        <p className="rounded-lg border border-dashed py-6 text-center text-xs text-muted-foreground">
          {primaryLabel} aralığında {project.name} için kayıtlı blok bulunamadı.
        </p>
      )}

      {/* Alt Proje Satır Listesi (Mini çubuklar + Dönem sütunları) */}
      {sortedRows.length > 0 && (
        <div className="space-y-1.5 pt-1">
          <div className="grid grid-cols-[minmax(0,1.2fr)_minmax(0,2fr)_88px_92px] items-end gap-3 px-2 text-[11px] text-muted-foreground">
            <span>Alt proje</span>
            <span className="flex justify-between tabular">
              <span>{seriesReport.buckets[0]?.label}</span>
              <span>{seriesReport.buckets[seriesReport.buckets.length - 1]?.label}</span>
            </span>
            <span className={cn("text-right", !focusTotal && "font-medium text-foreground")}>{currentColLabel}</span>
            <span className={cn("text-right", focusTotal && "font-medium text-foreground")}>{totalColLabel}</span>
          </div>
          <ul className="divide-y rounded-lg border bg-background/50">
            {sortedRows.map((row) => (
              <MicroSeriesListRow
                key={row.id}
                row={row}
                buckets={seriesReport.buckets}
                max={maxVal}
                partial={isPartial}
                focusTotal={focusTotal}
              />
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function MicroSeriesListRow({
  row,
  buckets,
  max,
  partial = true,
  focusTotal = false,
}: {
  row: MicroSeriesRow;
  buckets: { label: string; tipLabel: string; current: boolean }[];
  max: number;
  partial?: boolean;
  focusTotal?: boolean;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const last = row.values.length - 1;
  return (
    <li className="grid grid-cols-[minmax(0,1.2fr)_minmax(0,2fr)_88px_92px] items-center gap-3 px-3 py-2">
      <span className="flex min-w-0 items-center gap-2">
        <i className="size-2 shrink-0 rounded-full" style={{ background: row.color }} />
        <span className="truncate text-xs font-medium">{row.name}</span>
      </span>
      <span className="flex h-7 items-end gap-[2px]" onMouseLeave={() => setHover(null)}>
        {row.values.map((v, i) => (
          <span
            key={i}
            role="img"
            className="flex h-full min-w-0 flex-1 items-end"
            onMouseEnter={() => setHover(i)}
            aria-label={`${buckets[i]?.tipLabel}: ${formatDuration(v)}`}
          >
            <span
              className={cn(
                "bar-grow-y block w-full rounded-t-[3px] transition-[height,opacity,transform] duration-200 ease-out",
                partial && i === last && "opacity-55",
                hover !== null && hover !== i && "opacity-25",
                hover === i && "scale-y-[1.08] brightness-110",
              )}
              style={{
                height: v > 0 ? `${Math.max(8, (v / max) * 100)}%` : 0,
                background: row.color,
                animationDelay: `${Math.min(i * 15, 150)}ms`,
              }}
            />
          </span>
        ))}
      </span>
      {hover !== null ? (
        <span className="col-span-2 truncate text-right text-[11px] tabular">
          <span className="text-muted-foreground">{buckets[hover]?.label} · </span>
          <span className="font-medium text-foreground">{formatDuration(row.values[hover] ?? 0)}</span>
        </span>
      ) : (
        <>
          <span
            className={cn(
              "text-right text-xs tabular",
              !focusTotal
                ? row.current > 0
                  ? "font-semibold text-foreground"
                  : "font-normal text-muted-foreground"
                : "text-muted-foreground",
            )}
          >
            {row.current > 0 ? formatDuration(row.current) : "—"}
          </span>
          <span
            className={cn(
              "text-right text-xs tabular",
              focusTotal
                ? row.total > 0
                  ? "font-semibold text-foreground"
                  : "font-normal text-muted-foreground"
                : "text-muted-foreground",
            )}
          >
            {row.total > 0 ? formatDuration(row.total) : "—"}
          </span>
        </>
      )}
    </li>
  );
}

/** Proje detayı "Genel bakış" sekmesinde kompakt alt proje özeti. */
export function MicroProjectsSummary({
  project,
  period,
  onOpenTab,
}: {
  project: Tag;
  period: Period;
  onOpenTab: () => void;
}) {
  const { items, report, loading } = useMicroProjectData(project.id, project.name, period, false);
  if (loading || items.length === 0) return null;

  return (
    <div className="space-y-3 rounded-xl border bg-card p-4 shadow-xs">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold">
          <Layers className="size-3.5 text-primary" />
          <span>Alt projeler · {periodWord(period)}</span>
        </div>
        <Button variant="ghost" size="sm" className="h-6 px-2 text-[11px] text-muted-foreground" onClick={onOpenTab}>
          Haftalık / aylık dağılım
          <ChevronRight className="size-3" />
        </Button>
      </div>
      {report.totalSeconds === 0 ? (
        <p className="text-xs text-muted-foreground">Bu dönemde {project.name} için kayıtlı zaman bloğu yok.</p>
      ) : (
        <div className="space-y-2">
          {report.rows.map((r) => (
            <div key={r.micro.id} className="space-y-1 text-xs">
              <div className="flex items-center gap-2">
                <i className="size-2 shrink-0 rounded-full" style={{ background: `var(--c${r.micro.color})` }} />
                <span className="min-w-0 flex-1 truncate font-medium">{r.micro.name}</span>
                <span className="text-[11px] text-muted-foreground tabular">%{Math.round(r.share * 100)}</span>
                <span className="w-16 text-right font-medium tabular">{formatDuration(r.seconds)}</span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                <div
                  className="bar-grow-x h-full rounded-full transition-[width] duration-500 ease-[var(--ease-out-expo)]"
                  style={{
                    width: `${r.seconds > 0 ? Math.max(3, r.share * 100) : 0}%`,
                    background: `var(--c${r.micro.color})`,
                  }}
                />
              </div>
            </div>
          ))}
          {report.other.seconds > 0 && (
            <div className="flex items-center gap-2 pt-0.5 text-[11px] text-muted-foreground">
              <i className="size-2 shrink-0 rounded-full bg-muted-foreground/40" />
              <span className="min-w-0 flex-1 truncate">Diğer / Genel</span>
              <span className="tabular">%{Math.round(report.other.share * 100)}</span>
              <span className="w-16 text-right tabular">{formatDuration(report.other.seconds)}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Proje detayı "Mikro projeler" sekmesi: oluşturma, akıllı öneri/birleştirme ve takip. */
export function MicroProjectsPanel({ project, period }: { project: Tag; period: Period }) {
  const { items, report, analysis, suggestions, loading, error, save } = useMicroProjectData(
    project.id,
    project.name,
    period,
    true,
  );
  const [name, setName] = useState("");
  const [keywords, setKeywords] = useState("");
  const [budgetHours, setBudgetHours] = useState("");
  const [color, setColor] = useState<number>(1);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // Öneri birleştirme modu: birden çok öneriyi yeni alt projede birleştir veya mevcut bir alt projeye kat.
  const [mergeMode, setMergeMode] = useState(false);
  const [selectedSug, setSelectedSug] = useState<string[]>([]);
  const [mergeTarget, setMergeTarget] = useState<"new" | "existing">("new");
  const [mergeName, setMergeName] = useState("");
  const [mergeIntoId, setMergeIntoId] = useState("");

  useEffect(() => {
    if (!editingId) setColor(nextMicroColor(items));
  }, [items, editingId]);

  // Öneri listesi değişince artık var olmayan seçimleri temizle.
  useEffect(() => {
    const valid = new Set(suggestions.map((s) => s.name));
    setSelectedSug((prev) => prev.filter((n) => valid.has(n)));
    if (suggestions.length === 0) setMergeMode(false);
  }, [suggestions]);

  const selectedSuggestions = useMemo(
    () => suggestions.filter((s) => selectedSug.includes(s.name)),
    [suggestions, selectedSug],
  );

  function toggleMergeMode() {
    setMergeMode((prev) => !prev);
    setSelectedSug([]);
    setMergeName("");
    setMergeTarget(items.length > 0 && suggestions.length < 2 ? "existing" : "new");
    setMergeIntoId(items[0]?.id ?? "");
  }

  function toggleSuggestionPick(s: MicroSuggestion) {
    const has = selectedSug.includes(s.name);
    const next = has ? selectedSug.filter((n) => n !== s.name) : [...selectedSug, s.name];
    setSelectedSug(next);
    const nextSugs = suggestions.filter((x) => next.includes(x.name));
    if (!mergeName.trim() || nextSugs.every((x) => x.name !== mergeName.trim())) {
      const lead = [...nextSugs].sort((a, b) => b.seconds - a.seconds)[0];
      setMergeName(lead?.name ?? "");
    }
    if (next.length === 1 && items.length > 0) {
      setMergeTarget("existing");
      if (!mergeIntoId) setMergeIntoId(items[0]?.id ?? "");
    } else if (next.length >= 2 && mergeTarget === "existing" && !mergeIntoId) {
      setMergeTarget("new");
    }
  }

  async function applyMerge(e: React.FormEvent) {
    e.preventDefault();
    if (saving || selectedSuggestions.length === 0) return;
    if (mergeTarget === "existing") {
      const targetId = mergeIntoId || items[0]?.id;
      if (!targetId) return;
      setSaving(true);
      try {
        const ok = await save(mergeSuggestionsIntoExisting(items, targetId, selectedSuggestions));
        if (ok) {
          setSelectedSug([]);
          setMergeName("");
          setMergeMode(false);
        }
      } finally {
        setSaving(false);
      }
      return;
    }
    if (selectedSuggestions.length < 2 || !mergeName.trim()) return;
    setSaving(true);
    try {
      const merged = mergeSuggestionsIntoNew(
        selectedSuggestions,
        mergeName.trim(),
        nextMicroColor(items),
        crypto.randomUUID(),
      );
      const ok = await save([...items, merged]);
      if (ok) {
        setSelectedSug([]);
        setMergeName("");
        setMergeMode(false);
      }
    } finally {
      setSaving(false);
    }
  }

  const formRef = useRef<HTMLFormElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function startEdit(mp: MicroProject) {
    setEditingId(mp.id);
    setName(mp.name);
    setKeywords(mp.keywords.join(", "));
    setBudgetHours(mp.budgetHours ? String(mp.budgetHours) : "");
    setColor(mp.color);
    requestAnimationFrame(() => {
      formRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      nameInputRef.current?.focus();
    });
  }

  function resetForm() {
    setEditingId(null);
    setName("");
    setKeywords("");
    setBudgetHours("");
    setColor(nextMicroColor(items));
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    try {
      const parsedBudget = Number(budgetHours.replace(",", "."));
      const budget = Number.isFinite(parsedBudget) && parsedBudget > 0 ? parsedBudget : null;
      const entry: MicroProject = {
        id: editingId ?? crypto.randomUUID(),
        name: trimmed,
        keywords: parseKeywords(keywords),
        color,
        budgetHours: budget,
      };
      const next = editingId ? items.map((m) => (m.id === editingId ? entry : m)) : [...items, entry];
      if (await save(next)) resetForm();
    } finally {
      setSaving(false);
    }
  }

  async function addSuggestion(s: MicroSuggestion) {
    if (saving) return;
    setSaving(true);
    try {
      const entry: MicroProject = {
        id: crypto.randomUUID(),
        name: s.name,
        keywords: s.keywords,
        color: nextMicroColor(items),
        budgetHours: null,
      };
      await save([...items, entry]);
    } finally {
      setSaving(false);
    }
  }

  // Yüksek güvenli tanım düzenlemelerini (mevcut tekrar birleştirme, %85+ ortak geçişli başlıkları
  // mevcut alt projeye katma) otomatik uygula. Bloklara dokunmaz: projesiz bloklar aşağıda önerilir.
  const autoSigRef = useRef<string>("");
  const autoBusyRef = useRef(false);
  useEffect(() => {
    if (loading || autoBusyRef.current) return;
    const plan = planAutoMicroMaintenance(items, analysis);
    const nextItems = plan.nextItems;
    if (!nextItems) return;
    const sig = `${project.id}:${plan.summary.join("|")}`;
    if (autoSigRef.current === sig) return;
    autoSigRef.current = sig;
    autoBusyRef.current = true;

    setSaving(true);
    (async () => {
      try {
        if ((await save(nextItems)) && mountedRef.current && plan.summary.length > 0) {
          toast(`Otomatik düzenlendi: ${plan.summary.join(" · ")}`);
        }
      } catch (e) {
        if (mountedRef.current) toast(friendlyError(e), { tone: "error" });
      } finally {
        autoBusyRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    })();
  }, [loading, items, analysis, project.id, save]);

  // Yalnızca kullanıcının karar vermesi gereken (henüz tanımlı olmayan yeni alt projeler ve
  // orta güvenli eşleşmeler) öneri kartında gösterilir; kesin olanlar yukarıda otomatik uygulanır.
  const manualAbsorbs = useMemo(
    () => analysis.absorbSuggestions.filter((a) => a.confidence !== "high"),
    [analysis.absorbSuggestions],
  );
  const [dismissedBlocks, dismissBlocks] = useDismissedBlocks();
  const blockSuggestions = useMemo(
    () =>
      analysis.unassignedTransfers
        .filter((t) => !dismissedBlocks.has(t.blockId))
        .map((t) => ({
          blockId: t.blockId,
          start: t.start,
          end: t.end,
          note: t.note,
          projectId: project.id,
          projectName: project.name,
        })),
    [analysis.unassignedTransfers, dismissedBlocks, project.id, project.name],
  );
  const totalSmartActions = manualAbsorbs.length + analysis.newClusters.length;

  async function applyAbsorb(absorb: SmartAbsorbSuggestion) {
    if (saving) return;
    setSaving(true);
    try {
      if (await save(applyAbsorbSuggestion(items, absorb))) {
        toast(`${absorb.variants.join(", ")} → ${absorb.targetName} alt projesine katıldı`);
      }
    } finally {
      setSaving(false);
    }
  }

  async function applyAllSmart() {
    if (saving || totalSmartActions === 0) return;
    setSaving(true);
    try {
      const next = applyAllSmartRecommendations(
        items,
        { ...analysis, existingMerges: [], absorbSuggestions: manualAbsorbs, unassignedTransfers: [] },
        nextMicroColor,
      );
      if (await save(next)) {
        const parts: string[] = [];
        if (manualAbsorbs.length > 0) parts.push(`${manualAbsorbs.length} başlık mevcuta katıldı`);
        if (analysis.newClusters.length > 0) parts.push(`${analysis.newClusters.length} alt proje eklendi`);
        if (parts.length > 0) toast(`Uygulandı: ${parts.join(", ")}`);
      }
    } catch (e) {
      toast(friendlyError(e), { tone: "error" });
    } finally {
      setSaving(false);
    }
  }

  async function assignBlockToMicro(note: string, targetId: string) {
    if (saving || !note.trim() || !targetId) return;
    const kw = extractKeywordForBlock(note, project.name);
    if (!kw) return;
    setSaving(true);
    try {
      const next = items.map((m) =>
        m.id === targetId ? { ...m, keywords: mergeMicroKeywords(m.name, m.keywords, [kw]) } : m,
      );
      if (await save(next)) {
        const target = items.find((m) => m.id === targetId);
        if (target) toast(`"${kw}" → ${target.name} alt projesine bağlandı`);
      }
    } finally {
      setSaving(false);
    }
  }

  async function remove(id: string) {
    if (saving) return;
    const target = items.find((m) => m.id === id);
    setSaving(true);
    try {
      if (await save(items.filter((m) => m.id !== id))) {
        if (editingId === id) resetForm();
        if (target) toast(`"${target.name}" alt projesi silindi`);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4">
      <ErrorText>{error}</ErrorText>

      {/* Haftalık / Aylık Alt Proje Dağılımı (üstteki dönem filtresiyle senkron) */}
      {items.length > 0 && <MicroProjectsBreakdown project={project} items={items} period={period} />}

      {/* Alt proje ekleme / düzenleme formu */}
      <form
        ref={formRef}
        onSubmit={submit}
        className={cn(
          "space-y-3 rounded-xl border bg-card p-4 shadow-xs transition-shadow",
          editingId && "border-primary ring-1 ring-primary/30",
        )}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-semibold">
            {editingId ? "Alt projeyi düzenle" : `${project.name} altına alt proje (subkategori) ekle`}
          </div>
          {editingId && (
            <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={resetForm}>
              <X className="size-3" /> Vazgeç
            </Button>
          )}
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1.2fr)_minmax(0,1.4fr)_110px_auto]">
          <Input
            ref={nameInputRef}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Ad (ör. Pitchdeck, SD App, Tulpara Checkout)"
            className="h-8 text-xs"
          />
          <Input
            value={keywords}
            onChange={(e) => setKeywords(e.target.value)}
            placeholder="Ek anahtar sözcükler (virgülle, isteğe bağlı)"
            className="h-8 text-xs"
          />
          <Input
            value={budgetHours}
            onChange={(e) => setBudgetHours(e.target.value)}
            placeholder="Bütçe (sa)"
            inputMode="decimal"
            className="h-8 text-xs"
          />
          <Button type="submit" size="sm" className="h-8 px-3 text-xs" disabled={!name.trim() || saving}>
            <Plus className="size-3.5" />
            {editingId ? "Kaydet" : "Ekle"}
          </Button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <div className="flex items-center gap-1.5">
            <span>Renk:</span>
            {COLORS.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => setColor(c)}
                aria-label={`Renk ${c}`}
                className={cn(
                  "size-4 rounded-full transition-transform",
                  color === c
                    ? "scale-110 ring-2 ring-foreground ring-offset-2 ring-offset-card"
                    : "opacity-75 hover:opacity-100",
                )}
                style={{ background: `var(--c${c})` }}
              />
            ))}
          </div>
          <span>Zaman bloğu notunda mikro proje adı veya anahtar sözcükleri geçince süre otomatik toplanır.</span>
        </div>
      </form>

      <BlockSuggestionList
        title="Bu projeye ait olabilecek projesiz bloklar"
        items={blockSuggestions}
        onAssign={assignSuggestedBlocks}
        onDismiss={dismissBlocks}
      />

      {/* Yeni alt proje önerileri (kesin eşleşen başlıklar sorulmadan mevcut alt projeye katılır) */}
      {totalSmartActions > 0 && (
        <div className="space-y-3 rounded-xl border border-brand-2/35 bg-brand-soft/40 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <Sparkles className="size-3.5 text-brand-2" />
              <span>Yeni alt proje önerileri</span>
              <span className="rounded-full bg-background/80 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground tabular">
                {totalSmartActions}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {suggestions.length > 0 && (suggestions.length >= 2 || items.length > 0) && (
                <Button
                  type="button"
                  variant={mergeMode ? "secondary" : "outline"}
                  size="sm"
                  disabled={saving}
                  className="h-6 px-2 text-[11px]"
                  onClick={toggleMergeMode}
                >
                  <Combine className="size-3" />
                  {mergeMode ? "Vazgeç" : "Elle birleştir"}
                </Button>
              )}
              {!mergeMode && totalSmartActions >= 2 && (
                <Button
                  type="button"
                  size="sm"
                  disabled={saving}
                  className="h-6 px-2.5 text-[11px]"
                  onClick={() => void applyAllSmart()}
                >
                  <Wand2 className="size-3" />
                  Tümünü ekle
                </Button>
              )}
            </div>
          </div>

          {/* Orta güvenli mevcut alt projeye katma önerileri */}
          {manualAbsorbs.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-muted-foreground">
                Mevcut alt projeye katılabilecek başlıklar
              </div>
              {manualAbsorbs.map((a) => (
                <div
                  key={a.targetId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card/90 px-2.5 py-2 text-xs"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium">{a.variants.join(", ")}</span>
                      <ArrowRight className="size-3 text-muted-foreground" />
                      <span className="inline-flex items-center gap-1 font-semibold">
                        <i className="size-2 rounded-full" style={{ background: `var(--c${a.targetColor})` }} />
                        {a.targetName}
                      </span>
                      <span className="text-[11px] text-muted-foreground tabular">
                        {formatDuration(a.seconds)} · {a.blockCount} blok
                      </span>
                    </div>
                    <div className="text-[11px] text-muted-foreground">{a.reason}</div>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={saving}
                    className="h-6 px-2 text-[11px]"
                    onClick={() => void applyAbsorb(a)}
                  >
                    <Combine className="size-3" />
                    Kat
                  </Button>
                </div>
              ))}
            </div>
          )}

          {/* Otomatik kümelenmiş yeni alt proje önerileri */}
          {suggestions.length > 0 && (
            <div className="space-y-2">
              {manualAbsorbs.length > 0 && (
                <div className="text-[11px] font-medium text-muted-foreground">
                  Otomatik kümelenmiş yeni alt projeler
                </div>
              )}

              {mergeMode && (
                <p className="text-[11px] text-muted-foreground">
                  Elle birleştirmek istediğin önerileri seç — tüm isimler anahtar sözcük olarak eklenir ve süreleri tek
                  alt projede toplanır.
                </p>
              )}

              <div className="flex flex-wrap gap-1.5">
                {suggestions.map((s) => {
                  const picked = mergeMode && selectedSug.includes(s.name);
                  const mergedCount = s.mergedLabels && s.mergedLabels.length > 1 ? s.mergedLabels.length : 0;
                  return (
                    <button
                      key={s.name}
                      type="button"
                      disabled={saving}
                      title={
                        mergedCount > 0 ? `Otomatik birleştirilen başlıklar: ${s.mergedLabels!.join(" · ")}` : undefined
                      }
                      aria-pressed={mergeMode ? picked : undefined}
                      onClick={() => (mergeMode ? toggleSuggestionPick(s) : void addSuggestion(s))}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors disabled:opacity-50",
                        picked
                          ? "border-primary bg-primary/12 text-foreground"
                          : "bg-card hover:border-primary/50 hover:bg-accent",
                      )}
                    >
                      {mergeMode ? (
                        <span
                          className={cn(
                            "grid size-3.5 place-items-center rounded-full border",
                            picked ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/40",
                          )}
                        >
                          {picked && <Check className="size-2.5" />}
                        </span>
                      ) : (
                        <Plus className="size-3 text-primary" />
                      )}
                      <span className="font-medium">{s.name}</span>
                      {mergedCount > 0 && (
                        <span className="rounded-full bg-brand-soft px-1.5 py-0.5 text-[10px] font-medium text-brand-ink dark:text-brand-1">
                          {mergedCount} başlık
                        </span>
                      )}
                      <span className="text-[11px] text-muted-foreground tabular">
                        {formatDuration(s.seconds)} · {s.blockCount} blok
                      </span>
                    </button>
                  );
                })}
              </div>

              {mergeMode && selectedSuggestions.length > 0 && (
                <form
                  onSubmit={(e) => void applyMerge(e)}
                  className="card-enter space-y-2.5 rounded-lg border bg-card p-3 shadow-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="font-medium text-foreground">
                      {selectedSuggestions.length} öneri seçildi ·{" "}
                      <span className="text-muted-foreground tabular">
                        {formatDuration(selectedSuggestions.reduce((a, s) => a + s.seconds, 0))} ·{" "}
                        {selectedSuggestions.reduce((a, s) => a + s.blockCount, 0)} blok
                      </span>
                    </div>
                    {items.length > 0 && selectedSuggestions.length >= 2 && (
                      <div className="inline-flex rounded-md border bg-muted/50 p-0.5 text-[11px]">
                        <button
                          type="button"
                          onClick={() => setMergeTarget("new")}
                          className={cn(
                            "rounded px-2 py-0.5 font-medium transition-colors",
                            mergeTarget === "new"
                              ? "bg-background text-foreground shadow-2xs"
                              : "text-muted-foreground",
                          )}
                        >
                          Yeni alt proje
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setMergeTarget("existing");
                            if (!mergeIntoId) setMergeIntoId(items[0]?.id ?? "");
                          }}
                          className={cn(
                            "rounded px-2 py-0.5 font-medium transition-colors",
                            mergeTarget === "existing"
                              ? "bg-background text-foreground shadow-2xs"
                              : "text-muted-foreground",
                          )}
                        >
                          Mevcut alt projeye kat
                        </button>
                      </div>
                    )}
                  </div>

                  {mergeTarget === "existing" && items.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Select value={mergeIntoId || items[0]?.id || ""} onValueChange={setMergeIntoId}>
                        <SelectTrigger size="sm" className="h-8 min-w-52 flex-1 text-xs" aria-label="Hedef alt proje">
                          <SelectValue placeholder="Alt proje seç…" />
                        </SelectTrigger>
                        <SelectContent>
                          {items.map((m) => (
                            <SelectItem key={m.id} value={m.id}>
                              <span className="flex items-center gap-2">
                                <i className="size-2 rounded-full" style={{ background: `var(--c${m.color})` }} />
                                <span>{m.name}</span>
                              </span>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Button type="submit" size="sm" className="h-8 px-3 text-xs" disabled={saving}>
                        <Combine className="size-3.5" />
                        Mevcut alt projeye kat ({selectedSuggestions.length})
                      </Button>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        value={mergeName}
                        onChange={(e) => setMergeName(e.target.value)}
                        placeholder="Birleşik alt proje adı (ör. SD App)"
                        className="h-8 min-w-52 flex-1 text-xs"
                      />
                      <Button
                        type="submit"
                        size="sm"
                        className="h-8 px-3 text-xs"
                        disabled={saving || selectedSuggestions.length < 2 || !mergeName.trim()}
                      >
                        <Combine className="size-3.5" />
                        Birleştir ve ekle ({selectedSuggestions.length})
                      </Button>
                    </div>
                  )}

                  {selectedSuggestions.length === 1 && items.length === 0 && (
                    <p className="text-[11px] text-muted-foreground">
                      Yeni alt proje olarak birleştirmek için en az 1 öneri daha seç.
                    </p>
                  )}
                </form>
              )}
            </div>
          )}
        </div>
      )}

      {/* Mikro proje listesi ve süre dağılımı */}
      {loading ? (
        <div className="skeleton h-32 rounded-xl" />
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-dashed p-6 text-center text-xs text-muted-foreground">
          Henüz mikro proje tanımlanmadı. Yukarıdan ekleyebilir veya zaman bloklarından önerilenlere tek tıkla
          ekleyebilirsin.
        </div>
      ) : (
        <div className="space-y-2.5">
          {report.rows.map((r) => {
            const open = expanded === r.micro.id;
            const diff = r.seconds - r.prevSeconds;
            const budgetSec = r.micro.budgetHours ? r.micro.budgetHours * 3600 : null;
            const budgetPct = budgetSec ? Math.min(999, Math.round((r.seconds / budgetSec) * 100)) : null;
            return (
              <div key={r.micro.id} className="overflow-hidden rounded-xl border bg-card shadow-xs">
                <div className="flex flex-wrap items-center gap-3 p-3.5">
                  <button
                    type="button"
                    onClick={() => setExpanded(open ? null : r.micro.id)}
                    className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                  >
                    {open ? (
                      <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <i className="size-2.5 shrink-0 rounded-full" style={{ background: `var(--c${r.micro.color})` }} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-semibold">{r.micro.name}</span>
                        {r.micro.keywords.length > 0 && (
                          <span className="truncate text-[11px] text-muted-foreground">
                            ({r.micro.keywords.join(", ")})
                          </span>
                        )}
                      </div>
                      <div className="mt-1 flex items-center gap-2">
                        <div className="h-1.5 w-32 overflow-hidden rounded-full bg-muted">
                          <div
                            className="bar-grow-x h-full rounded-full transition-[width] duration-500 ease-[var(--ease-out-expo)]"
                            style={{
                              width: `${r.seconds > 0 ? Math.max(4, r.share * 100) : 0}%`,
                              background: `var(--c${r.micro.color})`,
                            }}
                          />
                        </div>
                        <span className="text-[11px] text-muted-foreground tabular">
                          %{Math.round(r.share * 100)} · {r.blocks.length} blok
                        </span>
                        {budgetPct !== null && (
                          <span
                            className={cn(
                              "rounded-full px-1.5 py-0.5 text-[10px] font-medium tabular",
                              budgetPct >= 100
                                ? "bg-destructive/12 text-destructive"
                                : budgetPct >= 80
                                  ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                                  : "bg-muted text-muted-foreground",
                            )}
                          >
                            Bütçe %{budgetPct} ({r.micro.budgetHours} sa)
                          </span>
                        )}
                      </div>
                    </div>
                  </button>

                  <div className="flex items-center gap-2">
                    <div className="text-right">
                      <div className="text-sm font-semibold tabular">{formatDuration(r.seconds)}</div>
                      {diff !== 0 && r.prevSeconds > 0 && (
                        <div
                          className={cn(
                            "text-[10px] tabular",
                            diff > 0 ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400",
                          )}
                        >
                          {diff > 0 ? `+${formatDuration(diff)}` : `-${formatDuration(-diff)}`}
                        </div>
                      )}
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      disabled={saving}
                      className="size-7 text-muted-foreground hover:text-foreground"
                      title="Düzenle"
                      onClick={() => startEdit(r.micro)}
                    >
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      disabled={saving}
                      className="size-7 text-muted-foreground hover:text-destructive"
                      title="Sil"
                      onClick={() => void remove(r.micro.id)}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </div>
                {open && (
                  <BlockList blocks={r.blocks} emptyText={`Bu dönemde ${r.micro.name} ile eşleşen zaman bloğu yok.`} />
                )}
              </div>
            );
          })}

          {report.other.blocks.length > 0 && (
            <div className="overflow-hidden rounded-xl border border-dashed bg-card/60">
              <button
                type="button"
                onClick={() => setExpanded(expanded === "__other" ? null : "__other")}
                className="flex w-full items-center gap-2.5 p-3.5 text-left"
              >
                {expanded === "__other" ? (
                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <i className="size-2.5 shrink-0 rounded-full bg-muted-foreground/40" />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium text-muted-foreground">Diğer / Eşleşmeyen bloklar</div>
                  <div className="text-[11px] text-muted-foreground tabular">
                    %{Math.round(report.other.share * 100)} · {report.other.blocks.length} blok
                  </div>
                </div>
                <span className="text-sm font-medium text-muted-foreground tabular">
                  {formatDuration(report.other.seconds)}
                </span>
              </button>
              {expanded === "__other" && (
                <BlockList
                  blocks={report.other.blocks}
                  emptyText=""
                  microProjects={items}
                  disabled={saving}
                  onAssign={(note, targetId) => void assignBlockToMicro(note, targetId)}
                />
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function BlockList({
  blocks,
  emptyText,
  microProjects,
  disabled,
  onAssign,
}: {
  blocks: MatchedBlock[];
  emptyText: string;
  microProjects?: MicroProject[];
  disabled?: boolean;
  onAssign?: (note: string, targetId: string) => void;
}) {
  if (blocks.length === 0) {
    return <div className="border-t bg-muted/20 px-4 py-3 text-xs text-muted-foreground">{emptyText}</div>;
  }
  return (
    <ul className="divide-y border-t bg-muted/15">
      {blocks.slice(0, 40).map((b) => (
        <li key={b.id} className="flex items-center gap-3 px-4 py-2 text-xs">
          <span className="w-20 shrink-0 text-[11px] text-muted-foreground tabular">
            {formatDate(new Date(b.start))}
          </span>
          <span className="w-24 shrink-0 text-[11px] text-muted-foreground tabular">
            {formatTime(new Date(b.start))}–{formatTime(new Date(b.end))}
          </span>
          <span className="min-w-0 flex-1 truncate">
            {b.note || <em className="text-muted-foreground">Not yok</em>}
          </span>
          {onAssign && microProjects && microProjects.length > 0 && b.note.trim() && (
            <Select value="" onValueChange={(id) => onAssign(b.note, id)} disabled={disabled}>
              <SelectTrigger
                size="sm"
                className="h-6 w-32 shrink-0 text-[11px] text-muted-foreground"
                aria-label="Alt projeye aktar"
              >
                <SelectValue placeholder="Alt projeye aktar…" />
              </SelectTrigger>
              <SelectContent>
                {microProjects.map((m) => (
                  <SelectItem key={m.id} value={m.id}>
                    <span className="flex items-center gap-1.5">
                      <i className="size-2 rounded-full" style={{ background: `var(--c${m.color})` }} />
                      <span>{m.name}</span>
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <span className="shrink-0 font-medium tabular">{formatDuration(b.seconds)}</span>
        </li>
      ))}
    </ul>
  );
}
