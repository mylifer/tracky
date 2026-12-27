import { useCallback, useEffect, useMemo, useState } from "react";
import { CalendarDays, Clock, Pause, Play, Sunrise, X } from "lucide-react";
import { api, formatDuration, type TrackingStatus } from "../api";
import Toolbar from "../components/Toolbar";
import { DeviceIcon } from "../components/DeviceIcon";
import { GoalRing } from "../components/Summary";
import { WeeklyTempoCard } from "../components/WeeklyTempoCard";
import { HATCH } from "../components/Calendar";
import { Button } from "../components/ui/button";
import { Card, CardContent } from "../components/ui/card";
import { addDays, formatTime, isoDate, parseIsoDate, startOfWeek, today } from "../lib/dates";
import { friendlyError, useChanged } from "../lib/feedback";
import { useLatest } from "../lib/latest";
import { useAnimatedNumber } from "../lib/motion";
import { tagColor, tagMap } from "../lib/tags";
import { useTauriEvent } from "../lib/useTauriEvent";
import { reviewGapSeconds } from "./review/gaps";
import { BlockSuggestions } from "../components/BlockSuggestions";
import { Queue } from "./today/Queue";
import { Label, type TodayData as Data, type TodayProps as Props } from "./today/shared";
import { AppsAndSites, Projects, Ribbon } from "./today/TodayDetails";

/** Sayfa açıkken rakamların yenilenme aralığı (takip sürerken süre artar). */
const REFRESH_MS = 60_000;

const longDate = new Intl.DateTimeFormat("tr-TR", { weekday: "long", day: "numeric", month: "long" });

/**
 * Bugün: günün süresi ve hedefi, şu an takip edilen iş, bekleyen işler (atanmamış süre,
 * aktarılmamış günler, öneriler, bütçe) ve günün projeleri tek ekranda.
 */
export default function Today({ tracking, onTogglePause, onOpenDay, onReview, onNavigate }: Props) {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const todayIso = isoDate(today());
  const begin = useLatest();

  const load = useCallback(async () => {
    const current = begin();
    const day = isoDate(today());
    const now = new Date();
    const yesterday = addDays(parseIsoDate(day), -1);
    const yesterdayCut = new Date(yesterday);
    yesterdayCut.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());
    const until = yesterdayCut.toISOString();
    const soft = <T,>(p: Promise<T>) => p.catch(() => null);
    const dayStartDate = parseIsoDate(day);
    const dayStartIso = dayStartDate.toISOString();
    const dayEndIso = addDays(dayStartDate, 1).toISOString();
    try {
      const [
        report,
        prev,
        prevFull,
        meetings,
        week,
        unassigned,
        planBlocks,
        ignored,
        pending,
        suggestions,
        budgets,
        goals,
        taxonomy,
        trends,
      ] = await Promise.all([
        // Şerit için çalışma blokları gerekir (zaman çizelgesiyle gelir).
        api.report(day, 1, true),
        soft(api.report(isoDate(yesterday), 1, false, until)),
        soft(api.report(isoDate(yesterday), 1, true)),
        soft(api.meetings(day, 1)),
        soft(api.report(isoDate(startOfWeek(today())), 7, false)),
        soft(api.unassigned(day, 1)),
        soft(api.getPlan(dayStartIso, dayEndIso)),
        soft(api.ignoredUnassigned()),
        soft(api.pendingTimesheetDays()),
        soft(api.suggestions()),
        soft(api.budgets()),
        soft(api.goals()),
        soft(api.taxonomy()),
        soft(api.trends(8)),
      ]);
      if (!current()) return;
      const reviewSeconds = reviewGapSeconds(report, planBlocks ?? [], unassigned, ignored ?? [], taxonomy?.tags);
      setData({
        report,
        yesterday: prev,
        yesterdayFull: prevFull,
        meetings: meetings ?? [],
        week,
        unassigned,
        reviewSeconds,
        pending: pending ?? [],
        suggestions,
        budgets,
        clients: taxonomy?.clients ?? [],
        tags: taxonomy?.tags ?? [],
        trends,
        dailyHours: goals?.dailyHours ?? 8,
        projectGoals: goals?.projectGoals ?? [],
      });
      setError(null);
    } catch (e) {
      if (current()) setError(friendlyError(e));
    }
  }, []);

  useEffect(() => {
    load();
    // Pencere gizliyken (menü çubuğunda sürerken) yenileme yok; görününce hemen yenilenir.
    const id = setInterval(() => document.visibilityState !== "hidden" && load(), REFRESH_MS);
    const onVisible = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);
  useChanged(load);
  useTauriEvent(api.onSync, load);
  useTauriEvent(api.onCalendar, load);

  return (
    <>
      <Toolbar title="Bugün">
        <span className="text-xs text-muted-foreground capitalize">{longDate.format(today())}</span>
        <Button variant="outline" size="sm" onClick={() => onOpenDay(todayIso)} title="Günü takvimde aç">
          <CalendarDays /> Takvimde aç
        </Button>
      </Toolbar>
      <div className="page-enter @container flex-1 overflow-y-auto px-5 pb-6">
        {error && <p className="pb-3 text-xs text-destructive selectable">{error}</p>}
        {!data && !error && (
          <div className="grid w-full gap-4" aria-busy>
            <div className="skeleton h-28 rounded-xl" />
            <div className="skeleton h-40 rounded-xl" />
            <div className="skeleton h-24 rounded-xl" />
          </div>
        )}
        {data && (
          <div className="grid w-full gap-4">
            <ResumeCard key={todayIso} data={data} todayIso={todayIso} onOpenDay={onOpenDay} />
            <div className="grid gap-4 @[760px]:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
              <Hero data={data} tracking={tracking} />
              <Now tracking={tracking} onToggle={onTogglePause} />
            </div>
            {data.trends && (
              <WeeklyTempoCard
                periods={data.trends.periods}
                series={data.trends.categories}
                projectSeries={data.trends.projects}
                tags={tagMap(data.tags)}
                compact
              />
            )}
            <Queue data={data} todayIso={todayIso} onReview={onReview} onNavigate={onNavigate} />
            <BlockSuggestions />
            <Ribbon report={data.report} day={todayIso} onOpen={() => onOpenDay(todayIso)} />
            <Projects data={data} />
            <AppsAndSites report={data.report} />
          </div>
        )}
      </div>
    </>
  );
}

/** "Dün nerede kaldım?" sabah kartı: dünün son projesi/pencereleri ve bugünün sıradaki toplantısı. */
function ResumeCard({ data, todayIso, onOpenDay }: { data: Data; todayIso: string; onOpenDay: (iso: string) => void }) {
  const storageKey = `kum.resume.dismissed.${todayIso}`;
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(storageKey) === "1";
    } catch {
      return false;
    }
  });
  const yesterdayIso = isoDate(addDays(parseIsoDate(todayIso), -1));

  const lastWork = useMemo(() => {
    const r = data.yesterdayFull;
    if (!r) return null;
    const tags = tagMap(r.tags);
    const blocks = (r.work?.blocks ?? []).filter((b) => b.activeSeconds >= 60);
    const lastBlock = blocks[blocks.length - 1];
    const project = lastBlock?.projectId ? tags.get(lastBlock.projectId) : undefined;
    const wins = (r.windows ?? []).slice().reverse();
    const seen = new Set<string>();
    const recentTitles: string[] = [];
    for (const w of wins) {
      const t = w.title.trim();
      if (!t || seen.has(t.toLowerCase())) continue;
      seen.add(t.toLowerCase());
      recentTitles.push(t);
      if (recentTitles.length >= 2) break;
    }
    if (!project && recentTitles.length === 0) return null;
    return { project, recentTitles };
  }, [data.yesterdayFull]);

  const upcoming = useMemo(() => {
    const now = Date.now();
    return data.meetings
      .filter((m) => !m.ignored && Date.parse(m.end) > now)
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  }, [data.meetings]);

  if (dismissed || (!lastWork && upcoming.length === 0)) return null;

  const dismiss = () => {
    setDismissed(true);
    try {
      localStorage.setItem(storageKey, "1");
    } catch {
      /* depolama kapalı */
    }
  };

  const nextMeeting = upcoming[0];

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border bg-card/80 px-4 py-2.5 text-xs shadow-xs">
      <span className="flex items-center gap-1.5 font-medium text-muted-foreground">
        <Sunrise className="size-3.5 text-amber-500" />
        Dün nerede kaldım
      </span>
      {lastWork && (
        <button
          type="button"
          onClick={() => onOpenDay(yesterdayIso)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left hover:underline"
          title="Dünü takvimde aç"
        >
          {lastWork.project && (
            <span className="inline-flex shrink-0 items-center gap-1.5 font-semibold text-foreground">
              <i className="size-2 rounded-full" style={{ background: tagColor(lastWork.project) }} />
              {lastWork.project.name}
            </span>
          )}
          {lastWork.recentTitles.length > 0 && (
            <span className="truncate text-muted-foreground">
              {lastWork.project ? "· " : ""}
              {lastWork.recentTitles.join(" · ")}
            </span>
          )}
        </button>
      )}
      {nextMeeting && (
        <span className="flex items-center gap-1.5 text-muted-foreground tabular">
          <Clock className="size-3 shrink-0" />
          <span>
            Sıradaki ({formatTime(new Date(nextMeeting.start))}):{" "}
            <b className="font-medium text-foreground">{nextMeeting.subject || "Toplantı"}</b>
            {upcoming.length > 1 && ` (+${upcoming.length - 1})`}
          </span>
        </span>
      )}
      <button
        type="button"
        onClick={dismiss}
        aria-label="Sabah kartını kapat"
        className="ml-auto rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}

/** Günün süresi, düne göre farkı ve hedef halkası; takip sürüyorsa hedefe tahmini varış. */
function Hero({ data, tracking }: { data: Data; tracking: TrackingStatus }) {
  const total = data.report.totalSeconds;
  const shownTotal = useAnimatedNumber(total);
  const target = data.dailyHours * 3600;
  const ratio = target ? total / target : 0;
  const before = data.yesterday?.totalSeconds;
  const diff = before !== undefined && before > 0 && total > 0 ? total - before : null;
  const left = target - total;
  const live = !tracking.paused && !tracking.needsPermission && !!tracking.current;
  const todayDevices = data.report.devices.filter((d) => d.seconds >= 60);
  const weekDevices = (data.week?.devices ?? []).filter((d) => d.seconds >= 60);
  const shownDevices = todayDevices.length > 1 ? todayDevices : weekDevices.length > 1 ? weekDevices : [];
  const devicesScope = todayDevices.length > 1 ? "Bugün" : "Bu hafta";
  return (
    <Card className="hero-surface gap-3">
      <CardContent className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <Label>Çalışma süresi</Label>
          <div className="mt-1 text-[28px] leading-none font-semibold tracking-tight tabular">
            {formatDuration(Math.round(shownTotal))}
          </div>
          <div className="mt-1.5 flex flex-wrap gap-x-1.5 text-[11px] text-muted-foreground tabular">
            {diff !== null && (
              <span>
                Dünün bu saatine göre{" "}
                <span className={diff >= 0 ? "text-success" : "text-destructive"}>
                  {diff >= 0 ? "+" : "−"}
                  {formatDuration(Math.abs(diff))}
                </span>
              </span>
            )}
            {target > 0 &&
              (left <= 0 ? (
                <span className="text-success">Günlük hedef doldu</span>
              ) : (
                <span>
                  {diff !== null && "· "}hedefe {formatDuration(left)}
                  {live && ` · tahmini ${formatTime(new Date(Date.now() + left * 1000))}`}
                </span>
              ))}
          </div>
          {shownDevices.length > 1 && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground tabular">
              <span className="text-[10px] opacity-75">{devicesScope}:</span>
              {shownDevices.map((d) => (
                <span
                  key={d.id}
                  className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/60 px-1.5 py-0.5 text-foreground/85"
                  title={d.model || d.name}
                >
                  <DeviceIcon id={d.id} os={d.os} model={d.model} className="size-3.5" />
                  <span className="max-w-28 truncate font-medium">{d.name}</span>
                  <span className="text-muted-foreground">{formatDuration(d.seconds)}</span>
                </span>
              ))}
            </div>
          )}
        </div>
        {target > 0 && <GoalRing ratio={ratio} target={target} />}
      </CardContent>
    </Card>
  );
}

/** Şu an takip edilen pencere, projesi ve duraklat/devam et. */
function Now({ tracking, onToggle }: { tracking: TrackingStatus; onToggle: () => void }) {
  const cur = tracking.paused || tracking.needsPermission ? null : tracking.current;
  const project = cur?.project ?? null;
  return (
    <Card className="gap-2">
      <CardContent className="flex h-full flex-col gap-1.5">
        <Label>Şu an</Label>
        {tracking.needsPermission ? (
          <p className="text-[13px] font-medium text-amber-700 dark:text-amber-400">Takip için izin gerekli</p>
        ) : tracking.paused ? (
          <p className="text-[13px] font-medium">
            Duraklatıldı
            {tracking.pausedUntil && (
              <span className="font-normal text-muted-foreground">
                {" "}
                · bitiş {formatTime(new Date(tracking.pausedUntil))}
              </span>
            )}
          </p>
        ) : cur ? (
          <>
            <div className="flex min-w-0 items-center gap-2 text-[13px] font-semibold">
              {project ? (
                <>
                  <i className="size-2.5 shrink-0 rounded-full" style={{ background: `var(--c${project.color})` }} />
                  <span className="truncate">{project.name}</span>
                  <span className="ml-auto shrink-0 text-xs font-normal text-muted-foreground tabular">
                    bugün {formatDuration(project.secondsToday)}
                  </span>
                </>
              ) : (
                <>
                  <i
                    className="size-2.5 shrink-0 rounded-full border border-muted-foreground/40"
                    style={{ background: HATCH }}
                  />
                  <span className="truncate text-muted-foreground">Projesiz</span>
                </>
              )}
            </div>
            <p className="truncate text-xs text-muted-foreground" title={cur.title || undefined}>
              {cur.appName}
              {cur.title && ` · ${cur.title}`}
            </p>
          </>
        ) : (
          <p className="text-[13px] text-muted-foreground">Boşta</p>
        )}
        {!tracking.needsPermission && (
          <div className="mt-auto pt-1">
            <Button variant="outline" size="sm" onClick={onToggle}>
              {tracking.paused ? <Play /> : <Pause />}
              {tracking.paused ? "Takibe devam et" : "Duraklat"}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
