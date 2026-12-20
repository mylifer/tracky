import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FileSpreadsheet, FolderKanban } from "lucide-react";
import { api, formatDuration, NO_PROJECT, type PlanBlock, type Report, type RuleField, type Tag } from "../api";
import { HATCH } from "../components/calendar/grid";
import { Button } from "../components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs";
import { addDays, formatDate, formatTime, isoDate, parseIsoDate, startOfWeek, today } from "../lib/dates";
import { friendlyError, notifyChanged, toast, undoable, useChanged } from "../lib/feedback";
import { useLatest } from "../lib/latest";
import { draw, fromApi, planApplies, toApi } from "../lib/plan";
import { rememberRecent } from "../lib/projectOptions";
import { tagColor } from "../lib/tags";
import { cn } from "../lib/utils";
import { DayTimeline } from "./review/DayTimeline";
import { GapInspector, pickGapChoices } from "./review/GapInspector";
import { buildDayReviews, fetchPlanForRange, type DayReview, type ReviewGap } from "./review/gaps";
import { AllDone, IgnoredList, ReviewSkeleton } from "./review/parts";

type Period = "today" | "week" | "lastWeek" | "days30" | "custom";
const PERIODS: { id: Period; label: string }[] = [
  { id: "today", label: "Bugün" },
  { id: "week", label: "Bu hafta" },
  { id: "lastWeek", label: "Geçen hafta" },
  { id: "days30", label: "Son 30 gün" },
];
const PERIOD_KEY = "kum.review.period";

/** Başka bir sayfadan verilen aralık (raporda bakılan gün/hafta/ay, zaman çizelgesindeki gün). */
export type ReviewRange = { start: string; days: number };

function rangeLabel({ start, days }: ReviewRange): string {
  const s = parseIsoDate(start);
  return days === 1 ? formatDate(s) : `${formatDate(s)} – ${formatDate(addDays(s, days - 1))}`;
}

function periodRange(p: Period, custom: ReviewRange | null): ReviewRange {
  const t = today();
  switch (p) {
    case "custom":
      return custom ?? { start: isoDate(startOfWeek(t)), days: 7 };
    case "today":
      return { start: isoDate(t), days: 1 };
    case "week":
      return { start: isoDate(startOfWeek(t)), days: 7 };
    case "lastWeek":
      return { start: isoDate(addDays(startOfWeek(t), -7)), days: 7 };
    case "days30":
      return { start: isoDate(addDays(t, -29)), days: 30 };
  }
}

function savedPeriod(): Period {
  try {
    const v = localStorage.getItem(PERIOD_KEY);
    if (PERIODS.some((p) => p.id === v)) return v as Period;
  } catch {
    /* depolama kapalı */
  }
  return "week";
}

/** Seçili günün proje dağılım çubuğu. */
function DaySummaryBar({
  day,
  optimistic,
  tags,
}: {
  day: DayReview;
  optimistic: Map<string, string>;
  tags: Map<string, Tag>;
}) {
  const { byProject, unassigned, total } = useMemo(() => {
    const map = new Map<string, number>();
    for (const b of day.assignedBlocks) {
      map.set(b.project.id, (map.get(b.project.id) ?? 0) + b.seconds);
    }
    let un = 0;
    for (const g of day.gaps) {
      const painted = optimistic.get(g.id);
      if (painted && painted !== NO_PROJECT) {
        map.set(painted, (map.get(painted) ?? 0) + g.seconds);
      } else if (!painted) {
        un += g.seconds;
      }
    }
    const list = [...map.entries()]
      .map(([id, seconds]) => ({ tag: tags.get(id), seconds }))
      .filter((x): x is { tag: Tag; seconds: number } => !!x.tag && x.seconds > 0)
      .sort((a, b) => b.seconds - a.seconds);
    const sum = list.reduce((a, b) => a + b.seconds, 0) + un;
    return { byProject: list, unassigned: un, total: sum };
  }, [day, optimistic, tags]);

  if (total <= 0) return null;
  const pct = Math.round(((total - unassigned) / total) * 100);

  return (
    <div className="space-y-2 rounded-2xl border bg-card px-4 py-3 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {byProject.slice(0, 5).map(({ tag, seconds }) => (
            <span key={tag.id} className="inline-flex items-center gap-1.5 text-foreground">
              <i className="size-2 rounded-full" style={{ background: tagColor(tag) }} aria-hidden />
              <span className="font-medium">{tag.name}</span>
              <span className="text-muted-foreground tabular">{formatDuration(seconds)}</span>
            </span>
          ))}
          {unassigned > 0 ? (
            <span className="inline-flex items-center gap-1.5 text-foreground">
              <i
                className="size-2 rounded-full border border-muted-foreground/50"
                style={{ background: HATCH }}
                aria-hidden
              />
              <span className="font-medium">Atanmamış</span>
              <span className="text-muted-foreground tabular">{formatDuration(unassigned)}</span>
            </span>
          ) : (
            <span className="font-medium text-emerald-600 dark:text-emerald-400">Gün tamamen sınıflandırıldı ✓</span>
          )}
        </div>
        <span className="text-muted-foreground tabular">
          Toplam <b className="font-semibold text-foreground">{formatDuration(total)}</b> · %{pct} projede
        </span>
      </div>
      <div className="flex h-2 w-full overflow-hidden rounded-full bg-muted">
        {byProject.map(({ tag, seconds }) => (
          <div
            key={tag.id}
            style={{ width: `${(seconds / total) * 100}%`, background: tagColor(tag) }}
            title={`${tag.name}: ${formatDuration(seconds)}`}
          />
        ))}
        {unassigned > 0 && (
          <div
            style={{ width: `${(unassigned / total) * 100}%`, background: HATCH }}
            title={`Atanmamış: ${formatDuration(unassigned)}`}
          />
        )}
      </div>
    </div>
  );
}

/**
 * Gözden geçir — Çift Bölmeli Stüdyo (Takvim + Müfettiş):
 * Solda günün dikey zaman şeridi, sağda seçili atanmamış boşluğun uygulama dökümü ve tek tık boyama.
 */
export default function Review({
  range,
  onOpenTimesheet,
  onOpenProjects,
}: {
  range?: ReviewRange | null;
  onOpenTimesheet: () => void;
  onOpenProjects: () => void;
}) {
  const [period, setPeriodState] = useState<Period>(() => (range ? "custom" : savedPeriod()));
  const setPeriod = (p: Period) => {
    setPeriodState(p);
    try {
      if (p !== "custom") localStorage.setItem(PERIOD_KEY, p);
    } catch {
      /* depolama kapalı */
    }
  };
  const { start, days } = periodRange(period, range ?? null);
  const [report, setReport] = useState<Report | null>(null);
  const [planBlocks, setPlanBlocks] = useState<PlanBlock[]>([]);
  const [likelyByKey, setLikelyByKey] = useState<Map<string, string>>(() => new Map());
  const [ignored, setIgnored] = useState<string[]>([]);
  const [pending, setPending] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [selectedGapId, setSelectedGapId] = useState<string | null>(null);
  // İyimser boyama: boşluk tıklandığı an sol şerit boyanır; yanıt gelince temizlenir.
  const [optimistic, setOptimistic] = useState<Map<string, string>>(() => new Map());

  const begin = useLatest();
  const shown = useRef("");
  const periodKey = `${start}/${days}`;
  const periodKeyRef = useRef(periodKey);
  periodKeyRef.current = periodKey;

  const load = useCallback(() => {
    const current = begin();
    const key = `${start}/${days}`;
    const switched = shown.current !== key;
    const startDate = parseIsoDate(start);
    // `timeline: true` zorunlu: Rust `windows` ve `work.blocks` alanlarını yalnızca bu açıkken doldurur.
    Promise.all([
      api.report(start, days, true),
      fetchPlanForRange(startDate, days),
      api.unassigned(start, days).catch(() => null),
    ]).then(
      ([r, pb, u]) => {
        if (!current()) return;
        shown.current = key;
        setReport(r);
        setPlanBlocks(pb);
        setLikelyByKey(
          new Map((u?.groups ?? []).flatMap((g) => (g.likelyProject ? ([[g.key, g.likelyProject]] as const) : []))),
        );
        if (switched) {
          setSelectedDay(null);
          setSelectedGapId(null);
        }
        setOptimistic(new Map());
        setError(null);
      },
      (e) => {
        if (!current()) return;
        if (switched) setReport(null);
        setError(friendlyError(e));
      },
    );
    api.ignoredUnassigned().then(
      (list) => current() && setIgnored(list),
      () => {},
    );
    api.pendingTimesheetDays().then(
      (list) => {
        if (!current()) return;
        const todayIso = isoDate(today());
        setPending(list.filter((d) => d < todayIso));
      },
      () => current() && setPending([]),
    );
  }, [start, days]);
  useEffect(load, [load]);
  useChanged(load);

  const tags = useMemo(() => report?.tags ?? [], [report]);
  const tagMap = useMemo(() => new Map(tags.map((t) => [t.id, t])), [tags]);
  const projects = useMemo(() => tags.filter((t) => t.kind === "project"), [tags]);
  const projectSeconds = useMemo(
    () => Object.fromEntries((report?.projects ?? []).flatMap((b) => (b.id ? [[b.id, b.seconds]] : []))),
    [report],
  );
  const ignoredSet = useMemo(() => new Set(ignored), [ignored]);

  const dayReviews = useMemo(
    () =>
      report ? buildDayReviews(report.windows, report.work.blocks, tagMap, ignoredSet, planBlocks, likelyByKey) : [],
    [report, tagMap, ignoredSet, planBlocks, likelyByKey],
  );

  // Aktif gün: seçili gün hâlâ varsa o; yoksa boşluğu olan en son gün; o da yoksa en son gün.
  const activeDay = useMemo<DayReview | null>(() => {
    if (dayReviews.length === 0) return null;
    if (selectedDay) {
      const hit = dayReviews.find((d) => d.day === selectedDay);
      if (hit) return hit;
    }
    for (let i = dayReviews.length - 1; i >= 0; i--) {
      if (dayReviews[i].gaps.some((g) => !optimistic.has(g.id))) return dayReviews[i];
    }
    return dayReviews[dayReviews.length - 1];
  }, [dayReviews, selectedDay, optimistic]);

  const remainingGaps = useMemo(
    () => (activeDay ? activeDay.gaps.filter((g) => !optimistic.has(g.id)) : []),
    [activeDay, optimistic],
  );

  const activeGapIndex = useMemo(() => {
    if (remainingGaps.length === 0) return -1;
    if (selectedGapId) {
      const idx = remainingGaps.findIndex((g) => g.id === selectedGapId);
      if (idx >= 0) return idx;
    }
    return 0;
  }, [remainingGaps, selectedGapId]);

  const activeGap = activeGapIndex >= 0 ? remainingGaps[activeGapIndex] : null;

  const nextIncompleteDay = useMemo(() => {
    if (!activeDay) return null;
    for (let i = dayReviews.length - 1; i >= 0; i--) {
      const d = dayReviews[i];
      if (d.day === activeDay.day) continue;
      const count = d.gaps.filter((g) => !optimistic.has(g.id)).length;
      if (count > 0) return { day: d.day, label: d.shortLabel, count };
    }
    return null;
  }, [dayReviews, activeDay, optimistic]);

  const totalRemainingGaps = dayReviews.reduce((sum, d) => sum + d.gaps.filter((g) => !optimistic.has(g.id)).length, 0);
  const totalRemainingSecs = dayReviews.reduce(
    (sum, d) => sum + d.gaps.filter((g) => !optimistic.has(g.id)).reduce((a, g) => a + g.seconds, 0),
    0,
  );

  const paintGap = useCallback(
    async (gap: ReviewGap, projectId: string, rule: [RuleField, string] | null) => {
      const startPeriod = periodKeyRef.current;
      if (projectId !== NO_PROJECT) rememberRecent(projectId);
      setSelectedDay((d) => d ?? gap.day);
      setOptimistic((prev) => {
        const next = new Map(prev);
        next.set(gap.id, projectId);
        return next;
      });
      const label = `${formatTime(new Date(gap.start))}–${formatTime(new Date(gap.end))}`;
      const pName = projectId === NO_PROJECT ? "İş dışı" : (projects.find((p) => p.id === projectId)?.name ?? "proje");
      const msg = rule ? `${label} → ${pName}, kural eklendi` : `${label} → ${pName}`;
      try {
        const dayDate = parseIsoDate(gap.day);
        if (planApplies(dayDate)) {
          const dayStart = dayDate.getTime();
          const dayEnd = addDays(dayDate, 1).getTime();
          const clampedStart = Math.max(dayStart, gap.start);
          const clampedEnd = Math.min(dayEnd, gap.end);
          const dayStartIso = new Date(dayStart).toISOString();
          const dayEndIso = new Date(dayEnd).toISOString();
          const existing = await api.getPlan(dayStartIso, dayEndIso);
          const nextSlots = draw(existing.map(fromApi), clampedStart, clampedEnd, projectId);
          await undoable(
            api.savePlan(dayStartIso, dayEndIso, nextSlots.map(toApi), [
              {
                start: new Date(clampedStart).toISOString(),
                end: new Date(clampedEnd).toISOString(),
                projectId,
              },
            ]),
            msg,
          );
        } else {
          await undoable(api.setRangeProject(gap.startIso, gap.endIso, projectId), msg);
        }
        if (rule && projectId !== NO_PROJECT) {
          await api.addRule(projectId, rule[0], rule[1]);
        }
        notifyChanged();
      } catch (e) {
        if (periodKeyRef.current === startPeriod) {
          setOptimistic((prev) => {
            const next = new Map(prev);
            next.delete(gap.id);
            return next;
          });
        }
        toast(friendlyError(e), { tone: "error" });
      }
    },
    [projects],
  );

  // Klavye kısayolu: 1–3 seçili boşluğu ilk 3 projeden birine tek tuşla boyar.
  const activeChoices = useMemo(
    () => (activeGap ? pickGapChoices(projects, activeGap.likely, projectSeconds) : []),
    [activeGap, projects, projectSeconds],
  );
  const keyHandler = useRef<((e: KeyboardEvent) => void) | null>(null);
  keyHandler.current = (e) => {
    if (!activeGap || e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey) return;
    const el = e.target as HTMLElement | null;
    if (el?.closest("input, textarea, select, [contenteditable], [role=dialog], [role=listbox], [role=menu]")) return;
    const n = Number(e.key);
    if (n >= 1 && n <= activeChoices.length) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) void paintGap(activeGap, activeChoices[n - 1].id, null);
    }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyHandler.current?.(e);
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  return (
    <div className="w-full space-y-4 px-6 pt-1 pb-12">
      {/* Üst çubuk: dönem özeti + dönem sekmeleri */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-xs text-muted-foreground">
          {report ? (
            totalRemainingGaps > 0 ? (
              <span>
                <b className="font-semibold text-foreground tabular">{totalRemainingGaps} boşluk</b> ·{" "}
                <b className="font-semibold text-foreground tabular">{formatDuration(totalRemainingSecs)}</b> atanmamış
              </span>
            ) : (
              <span>Bu dönemde tüm çalışma süreleri sınıflandırılmış</span>
            )
          ) : (
            <span>Gün akışı ve atanmamış boşluklar</span>
          )}
        </div>
        <Tabs value={period} onValueChange={(v) => setPeriod(v as Period)}>
          <TabsList aria-label="Dönem">
            {range && (
              <TabsTrigger value="custom" className="px-3">
                {rangeLabel(range)}
              </TabsTrigger>
            )}
            {PERIODS.map((p) => (
              <TabsTrigger key={p.id} value={p.id} className="px-3">
                {p.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>

      {error && <p className="px-1 text-xs text-destructive selectable">{error}</p>}

      {!report && !error ? (
        <ReviewSkeleton />
      ) : report ? (
        <>
          {projects.length === 0 ? (
            <div className="flex items-center gap-3 rounded-xl border border-dashed px-4 py-3 text-[13px]">
              <FolderKanban className="size-5 shrink-0 text-primary" />
              <p className="flex-1 text-muted-foreground">Süreyi atamak için önce bir proje ekle.</p>
              <Button size="sm" onClick={onOpenProjects}>
                Proje ekle
              </Button>
            </div>
          ) : activeDay ? (
            <>
              {/* Çok günlü dönemde gün seçici haplar */}
              {dayReviews.length > 1 && (
                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Gün seçimi">
                  {dayReviews
                    .filter((d, idx) => idx >= dayReviews.length - 10 || d.gaps.some((g) => !optimistic.has(g.id)))
                    .map((d) => {
                      const leftCount = d.gaps.filter((g) => !optimistic.has(g.id)).length;
                      const leftSecs = d.gaps.filter((g) => !optimistic.has(g.id)).reduce((a, g) => a + g.seconds, 0);
                      const isActive = d.day === activeDay.day;
                      return (
                        <button
                          key={d.day}
                          type="button"
                          onClick={() => {
                            setSelectedDay(d.day);
                            setSelectedGapId(null);
                          }}
                          aria-pressed={isActive}
                          className={cn(
                            "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                            isActive
                              ? "border-primary/70 bg-primary/12 font-semibold text-foreground"
                              : "border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground",
                          )}
                        >
                          <span>{d.shortLabel}</span>
                          {leftCount > 0 ? (
                            <span className="rounded bg-muted px-1 py-0.5 text-[10px] font-medium text-foreground tabular">
                              {formatDuration(leftSecs)}
                            </span>
                          ) : (
                            <span className="text-[11px] text-emerald-600 dark:text-emerald-400">✓</span>
                          )}
                        </button>
                      );
                    })}
                </div>
              )}

              {/* Seçili günün proje dağılımı */}
              <DaySummaryBar day={activeDay} optimistic={optimistic} tags={tagMap} />

              {/* Çift Bölmeli Stüdyo: Sol = Dikey Gün Şeridi, Sağ = Boşluk Müfettişi */}
              <div className="grid grid-cols-1 items-start gap-4 md:grid-cols-[310px_minmax(0,1fr)]">
                <DayTimeline
                  day={activeDay}
                  selectedGapId={activeGap?.id ?? null}
                  optimistic={optimistic}
                  tags={tagMap}
                  onSelectGap={setSelectedGapId}
                />
                <GapInspector
                  gap={activeGap}
                  gapIndex={activeGapIndex}
                  gapCount={remainingGaps.length}
                  projects={projects}
                  projectSeconds={projectSeconds}
                  nextIncompleteDay={nextIncompleteDay}
                  onPrev={() =>
                    remainingGaps.length > 1 &&
                    setSelectedGapId(
                      remainingGaps[(activeGapIndex - 1 + remainingGaps.length) % remainingGaps.length].id,
                    )
                  }
                  onNext={() =>
                    remainingGaps.length > 1 &&
                    setSelectedGapId(remainingGaps[(activeGapIndex + 1) % remainingGaps.length].id)
                  }
                  onPaint={paintGap}
                  onJumpDay={(day) => {
                    setSelectedDay(day);
                    setSelectedGapId(null);
                  }}
                />
              </div>
            </>
          ) : (
            <AllDone />
          )}

          {/* Alt satır: gizlenenler + çizelge hatırlatması */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            {ignored.length > 0 ? (
              <IgnoredList
                keys={ignored}
                onShow={(key) =>
                  api.ignoreUnassigned(key, false).then(
                    () => notifyChanged(),
                    (e) => toast(friendlyError(e), { tone: "error" }),
                  )
                }
              />
            ) : (
              <span />
            )}
            {pending.length > 0 && (
              <button
                type="button"
                onClick={onOpenTimesheet}
                className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <FileSpreadsheet className="size-3.5 text-emerald-500" />
                Bu hafta <b className="font-semibold text-foreground tabular">{pending.length} gün</b> çizelgeye
                aktarılmadı
              </button>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}
