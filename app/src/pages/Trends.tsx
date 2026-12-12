import { useCallback, useEffect, useMemo, useState } from "react";
import { Layers, Plus, Search as SearchIcon, Sparkles } from "lucide-react";
import {
  api,
  formatDuration,
  type Budgets,
  type BudgetUsage,
  type CalendarMeeting,
  type Client,
  type ClientContract,
  type MicroProject,
  type RhythmReport,
  type Tag,
  type TrendSeries,
  type Trends as TrendsData,
} from "../api";
import { MicroProjectsBreakdown } from "../components/MicroProjectsPanel";
import { RhythmPanel } from "../components/RhythmPanel";
import { WeeklyTempoCard } from "../components/WeeklyTempoCard";
import { ErrorText, Page } from "../components/settings";
import { Button } from "../components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs";
import { addDays, formatDate, isoDate, today } from "../lib/dates";
import { UNCATEGORIZED, clientColor, tagColor } from "../lib/tags";
import { budgetRatio, budgetState, burnDown, formatDays, isMonthlyBudget, monthlyPace, weeksLeft } from "../lib/budget";
import { cn } from "../lib/utils";
import { CHANGED, friendlyError, useChanged } from "../lib/feedback";
import { useLatest } from "../lib/latest";
import { formatHours, timesheetWeekly, weekPeriodStarts } from "../lib/insights";
import { answerSmartQuery, type SmartAnswer } from "../lib/smartQuery";

const WEEK_OPTIONS = [8, 12, 26] as const;
type Kind = "projects" | "micro" | "categories" | "rhythm";

/**
 * Eğilimler: proje ve kategorilerin son haftalardaki süresi. Her satır kendi renginde küçük bir
 * haftalık çubuk grafik; tüm satırlar aynı ölçekte (büyüklükler kıyaslanabilsin). Süren hafta
 * yarım olduğundan soluk çizilir ve ortalamaya katılmaz.
 */
type TrendsSnapshot = {
  data: TrendsData;
  /** Takip edilen ham proje serileri (Kategoriler sekmesinde WeeklyTempoCard tutarlı olsun). */
  rawProjects: TrendSeries[];
  tags: Map<string, Tag>;
  patterns: Map<string, string>;
  targets: Map<string, number>;
  budgets: Budgets | null;
  clients: Client[];
  links: Record<string, string>;
  sheet: boolean;
  version: number;
  at: number;
};

const trendsCache = new Map<number, TrendsSnapshot>();
const rhythmCache = new Map<
  number,
  {
    report: RhythmReport;
    meetings: CalendarMeeting[];
    contracts: Record<string, ClientContract>;
    version: number;
    at: number;
  }
>();
let trendsVersion = 0;
const TRENDS_FRESH_MS = 30_000;
if (typeof window !== "undefined") {
  window.addEventListener(CHANGED, () => {
    trendsVersion += 1;
  });
}

async function fetchTrendsSnapshot(weeks: number, fetchVersion: number): Promise<TrendsSnapshot> {
  const expectedPeriods = weekPeriodStarts(weeks);
  const [rawTrends, sheetMap, t, g, b] = await Promise.all([
    api.trends(weeks),
    timesheetWeekly(expectedPeriods).catch(() => null),
    api.taxonomy(),
    api.goals(),
    api.budgets().catch(() => null),
  ]);
  const periods = rawTrends.periods.length >= expectedPeriods.length ? rawTrends.periods : expectedPeriods;
  const d: TrendsData = sheetMap
    ? { ...rawTrends, periods, projects: [...sheetMap].map(([id, seconds]) => ({ id, seconds })) }
    : { ...rawTrends, periods };
  const nextTargets = new Map((g.projectGoals ?? []).map((x) => [x.projectId, x.minutes * 60]));
  const nextTags = new Map(t.tags.map((x) => [x.id, x]));
  const first = new Map<string, string>();
  for (const r of t.rules) if (r.field === "title" && !first.has(r.tagId)) first.set(r.tagId, r.pattern);
  return {
    data: d,
    rawProjects: rawTrends.projects,
    tags: nextTags,
    patterns: first,
    targets: nextTargets,
    budgets: b,
    clients: t.clients,
    links: t.projectClients,
    sheet: !!sheetMap,
    version: fetchVersion,
    at: Date.now(),
  };
}

/** Arka planda Eğilimler önbelleğini sessizce doldurur (ilk açılış 0 ms olsun). */
export function prefetchTrends(weeks = 8): void {
  const cached = trendsCache.get(weeks);
  if (cached && cached.version === trendsVersion && Date.now() - cached.at < TRENDS_FRESH_MS) return;
  const fetchVersion = trendsVersion;
  fetchTrendsSnapshot(weeks, fetchVersion).then(
    (snap) => {
      const cur = trendsCache.get(weeks);
      if (fetchVersion === trendsVersion && (!cur || snap.version >= cur.version)) {
        trendsCache.set(weeks, snap);
      }
    },
    () => {},
  );
}

export default function Trends({
  onSearch,
  onAddProject,
  onOpenProjectMicro,
}: {
  onSearch: (query: string) => void;
  onAddProject: () => void;
  onOpenProjectMicro?: (projectId: string) => void;
}) {
  const [weeks, setWeeks] = useState<number>(8);
  const [kind, setKind] = useState<Kind | null>(null);
  const [microMap, setMicroMap] = useState<Record<string, MicroProject[]>>({});
  const [microProjectId, setMicroProjectId] = useState<string | null>(null);
  const initial = trendsCache.get(weeks);
  const [data, setData] = useState<TrendsData | null>(() => initial?.data ?? null);
  const [rawProjects, setRawProjects] = useState<TrendSeries[]>(() => initial?.rawProjects ?? []);
  const [tags, setTags] = useState<Map<string, Tag>>(() => initial?.tags ?? new Map());
  // Proje → aranacak sözcük: ilk başlık kuralının deseni (proje adı kuralla aynı olmayabilir).
  const [patterns, setPatterns] = useState<Map<string, string>>(() => initial?.patterns ?? new Map());
  // Proje → haftalık hedef (saniye).
  const [targets, setTargets] = useState<Map<string, number>>(() => initial?.targets ?? new Map());
  const [budgets, setBudgets] = useState<Budgets | null>(() => initial?.budgets ?? null);
  const [rhythm, setRhythm] = useState<RhythmReport | null>(() => rhythmCache.get(weeks)?.report ?? null);
  const [rhythmWeeks, setRhythmWeeks] = useState<number>(() => (rhythmCache.has(weeks) ? weeks : 0));
  const [rhythmMeetings, setRhythmMeetings] = useState<CalendarMeeting[]>(() => rhythmCache.get(weeks)?.meetings ?? []);
  const [contracts, setContracts] = useState<Record<string, ClientContract>>(
    () => rhythmCache.get(weeks)?.contracts ?? {},
  );
  const [clients, setClients] = useState<Client[]>(() => initial?.clients ?? []);
  const [links, setLinks] = useState<Record<string, string>>(() => initial?.links ?? {});
  const [error, setError] = useState<string | null>(null);
  // Proje serileri zaman çizelgesinden mi (yoksa takip edilen süre).
  const [sheet, setSheet] = useState(() => initial?.sheet ?? false);
  const [tick, setTick] = useState(0);
  const bump = useCallback(() => {
    trendsVersion += 1;
    setTick((t) => t + 1);
  }, []);
  useChanged(bump);

  useEffect(() => {
    const cached = trendsCache.get(weeks);
    if (cached) {
      setData(cached.data);
      setRawProjects(cached.rawProjects);
      setTags(cached.tags);
      setPatterns(cached.patterns);
      setTargets(cached.targets);
      setBudgets(cached.budgets);
      setClients(cached.clients);
      setLinks(cached.links);
      setSheet(cached.sheet);
      setError(null);
      if (cached.version === trendsVersion && Date.now() - cached.at < TRENDS_FRESH_MS) return;
    }

    let live = true;
    const fetchVersion = trendsVersion;
    const expectedPeriods = weekPeriodStarts(weeks);
    Promise.all([
      api.trends(weeks),
      timesheetWeekly(expectedPeriods).catch(() => null),
      api.taxonomy(),
      api.goals(),
      api.budgets().catch(() => null),
    ]).then(
      ([rawTrends, sheetMap, t, g, b]) => {
        if (!live) return;
        const periods = rawTrends.periods.length >= expectedPeriods.length ? rawTrends.periods : expectedPeriods;
        const d: TrendsData = sheetMap
          ? { ...rawTrends, periods, projects: [...sheetMap].map(([id, seconds]) => ({ id, seconds })) }
          : { ...rawTrends, periods };
        const nextTargets = new Map((g.projectGoals ?? []).map((x) => [x.projectId, x.minutes * 60]));
        const nextTags = new Map(t.tags.map((x) => [x.id, x]));
        const first = new Map<string, string>();
        for (const r of t.rules) if (r.field === "title" && !first.has(r.tagId)) first.set(r.tagId, r.pattern);
        const snap: TrendsSnapshot = {
          data: d,
          rawProjects: rawTrends.projects,
          tags: nextTags,
          patterns: first,
          targets: nextTargets,
          budgets: b,
          clients: t.clients,
          links: t.projectClients,
          sheet: !!sheetMap,
          version: fetchVersion,
          at: Date.now(),
        };
        trendsCache.set(weeks, snap);
        setSheet(snap.sheet);
        setTargets(snap.targets);
        setData(snap.data);
        setRawProjects(snap.rawProjects);
        setTags(snap.tags);
        setBudgets(snap.budgets);
        setClients(snap.clients);
        setLinks(snap.links);
        setPatterns(snap.patterns);
        setError(null);
      },
      (e) => live && setError(friendlyError(e)),
    );
    return () => {
      live = false;
    };
  }, [weeks, tick]);

  // Proje yoksa kategorilerle açılır.
  const shownKind: Kind = kind ?? (data && data.projects.length === 0 ? "categories" : "projects");

  // Ritim ısı haritası + toplantı maliyeti yalnızca Ritim sekmesine geçildiğinde yüklenir.
  useEffect(() => {
    if (shownKind !== "rhythm") return;
    const cached = rhythmCache.get(weeks);
    if (cached) {
      setRhythm(cached.report);
      setRhythmWeeks(weeks);
      setRhythmMeetings(cached.meetings);
      setContracts(cached.contracts);
      setError(null);
      if (cached.version === trendsVersion && Date.now() - cached.at < TRENDS_FRESH_MS) return;
    }
    let live = true;
    const fetchVersion = trendsVersion;
    const days = weeks * 7;
    const startIso = isoDate(addDays(today(), -(days - 1)));
    Promise.all([
      api.rhythm(days),
      api.meetings(startIso, days).catch(() => [] as CalendarMeeting[]),
      api.clientContracts().catch(() => ({}) as Record<string, ClientContract>),
    ]).then(
      ([r, m, c]) => {
        if (!live) return;
        rhythmCache.set(weeks, { report: r, meetings: m, contracts: c, version: fetchVersion, at: Date.now() });
        setRhythm(r);
        setRhythmWeeks(weeks);
        setRhythmMeetings(m);
        setContracts(c);
        setError(null);
      },
      (e) => {
        if (!live) return;
        setError(friendlyError(e));
      },
    );
    return () => {
      live = false;
    };
  }, [shownKind, weeks, tick]);

  useEffect(() => {
    let live = true;
    api.microProjects().then(
      (m) => live && setMicroMap(m),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [tick]);

  const microProjectsList = useMemo(
    () =>
      Object.entries(microMap)
        .filter(([, list]) => list.length > 0)
        .map(([id, list]) => ({ project: tags.get(id), list }))
        .filter((x): x is { project: Tag; list: MicroProject[] } => !!x.project)
        .sort((a, b) => b.list.length - a.list.length || a.project.name.localeCompare(b.project.name, "tr")),
    [microMap, tags],
  );
  const activeMicro = microProjectsList.find((x) => x.project.id === microProjectId) ?? microProjectsList[0] ?? null;

  const series = data ? (shownKind === "projects" ? data.projects : data.categories) : [];
  const max = useMemo(() => Math.max(1, ...series.flatMap((s) => s.seconds)), [series]);

  return (
    <Page title="Eğilimler">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={shownKind} onValueChange={(v) => setKind(v as Kind)}>
          <TabsList aria-label="Tür">
            <TabsTrigger value="projects" className="px-3">
              Projeler
            </TabsTrigger>
            <TabsTrigger value="micro" className="gap-1.5 px-3">
              <span>Alt projeler</span>
              {microProjectsList.length > 0 && (
                <span className="rounded-full bg-primary/15 px-1.5 py-px text-[10px] font-semibold text-primary tabular">
                  {microProjectsList.reduce((s, x) => s + x.list.length, 0)}
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger value="categories" className="px-3">
              Kategoriler
            </TabsTrigger>
            <TabsTrigger value="rhythm" className="px-3">
              Ritim
            </TabsTrigger>
          </TabsList>
        </Tabs>
        {shownKind !== "micro" && (
          <Tabs value={String(weeks)} onValueChange={(v) => setWeeks(Number(v))}>
            <TabsList aria-label="Dönem">
              {WEEK_OPTIONS.map((w) => (
                <TabsTrigger key={w} value={String(w)} className="px-3">
                  {w} hafta
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        )}
      </div>
      <ErrorText>{error}</ErrorText>
      <LocalAnalystBar />
      {data && shownKind !== "rhythm" && shownKind !== "micro" && (
        <WeeklyTempoCard
          periods={data.periods}
          series={shownKind === "projects" ? data.projects : data.categories}
          projectSeries={shownKind === "projects" ? data.projects : rawProjects}
          tags={tags}
          asHours={shownKind === "projects" && sheet}
        />
      )}
      {shownKind === "micro" ? (
        activeMicro ? (
          <div className="space-y-3">
            {microProjectsList.length > 1 && (
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Ana proje">
                {microProjectsList.map(({ project, list }) => {
                  const active = project.id === activeMicro.project.id;
                  return (
                    <button
                      key={project.id}
                      type="button"
                      onClick={() => setMicroProjectId(project.id)}
                      className={cn(
                        "inline-flex h-7 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors",
                        active ? "border-transparent bg-foreground text-background" : "bg-card hover:bg-accent",
                      )}
                    >
                      <i className="size-2 rounded-full" style={{ background: tagColor(project) }} />
                      <span>{project.name}</span>
                      <span className={cn("text-[11px] tabular", active ? "opacity-75" : "text-muted-foreground")}>
                        {list.length}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            <MicroProjectsBreakdown
              project={activeMicro.project}
              items={activeMicro.list}
              onManage={onOpenProjectMicro ? () => onOpenProjectMicro(activeMicro.project.id) : undefined}
            />
          </div>
        ) : (
          <div className="space-y-3 rounded-xl border border-dashed bg-card/50 p-6 text-center">
            <Layers className="mx-auto size-6 text-muted-foreground/70" />
            <div className="space-y-1">
              <div className="text-sm font-medium">Henüz alt proje (subkategori) tanımlanmadı</div>
              <p className="mx-auto max-w-md text-xs text-muted-foreground">
                Projeler sayfasından bir projeye (ör. Trumore) girip <b>Alt projeler</b> sekmesinden subkategorilerini
                eklediğinde burada haftalık ve aylık zaman dağılımını güncel hafta dahil takip edebilirsin.
              </p>
            </div>
            <Button size="sm" variant="outline" onClick={onAddProject}>
              Projeler’e git
            </Button>
          </div>
        )
      ) : shownKind === "rhythm" ? (
        <RhythmPanel
          rhythm={rhythmWeeks === weeks ? rhythm : null}
          tags={tags}
          weeks={weeks}
          meetings={rhythmWeeks === weeks ? rhythmMeetings : []}
          contracts={contracts}
          links={links}
          dayHours={budgets?.dayHours ?? 8}
        />
      ) : (
        <>
          {data && data.projects.length === 0 && shownKind === "categories" && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed px-4 py-2.5 text-xs text-muted-foreground">
              <span>Henüz proje yok: proje ya da müşteri bazında süreyi görmek için bir proje ekle.</span>
              <Button size="sm" variant="outline" onClick={onAddProject}>
                <Plus /> Proje ekle
              </Button>
            </div>
          )}

          {data && series.length === 0 ? (
            shownKind === "projects" ? (
              <div className="space-y-3 rounded-xl border bg-card px-5 py-4 shadow-xs">
                <p className="text-sm text-muted-foreground">
                  Henüz bir projeye düşen süre yok. Proje, pencere başlığında geçen bir sözcükle (örn. proje ya da
                  müşteri adı) uygulamalar arası çalışmayı toplar.
                </p>
                <Button size="sm" onClick={onAddProject}>
                  <Plus /> Proje ekle
                </Button>
              </div>
            ) : (
              <p className="px-1 text-sm text-muted-foreground">Bu dönemde kayıt yok.</p>
            )
          ) : data ? (
            <section className="space-y-2">
              <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)_88px_88px] items-end gap-3 px-4 text-[11px] text-muted-foreground">
                <span>{shownKind === "projects" ? "Proje" : "Kategori"}</span>
                <span className="flex justify-between tabular">
                  <span>{data.periods.length > 0 ? formatDate(new Date(data.periods[0])) : ""}</span>
                  <span>bu hafta</span>
                </span>
                <span className="text-right">Bu hafta</span>
                <span className="text-right" title="İlk kayıttan bu yana tamamlanmış haftaların ortalaması">
                  Haftalık ort.
                </span>
              </div>
              <ul className="divide-y rounded-xl border bg-card shadow-xs">
                {series.map((s) => {
                  const tag = s.id ? tags.get(s.id) : undefined;
                  const name = tag?.name ?? (shownKind === "projects" ? "Projesiz" : UNCATEGORIZED);
                  return (
                    <Row
                      key={s.id ?? "\u0000none"}
                      name={name}
                      color={tagColor(tag)}
                      seconds={s.seconds}
                      format={shownKind === "projects" && sheet ? (v) => formatHours(v / 3600) : formatDuration}
                      periods={data.periods}
                      max={max}
                      target={shownKind === "projects" && s.id ? targets.get(s.id) : undefined}
                      // Kategoriler uygulama kurallarıyla tanımlı: adlarıyla aramak bir şey bulmaz.
                      onSearch={tag?.kind === "project" ? () => onSearch(patterns.get(tag.id) ?? tag.name) : undefined}
                    />
                  );
                })}
              </ul>
              <p className="px-1 text-xs text-muted-foreground">
                {shownKind === "projects" && sheet
                  ? "Çubuklar haftalık zaman çizelgesi saati (tüm satırlarda aynı ölçek); soluk olan süren hafta."
                  : "Çubuklar haftalık süre (tüm satırlarda aynı ölçek); soluk olan süren hafta."}
                {shownKind === "projects" && " Proje adına tıklayınca o projenin pencerelerini arar."}
              </p>
            </section>
          ) : null}
          {data && budgets && shownKind === "projects" && budgets.projects.length + budgets.clients.length > 0 && (
            <BudgetSection data={data} budgets={budgets} tags={tags} clients={clients} links={links} weeks={weeks} />
          )}
        </>
      )}
    </Page>
  );
}

function Row({
  name,
  color,
  seconds,
  format,
  periods,
  max,
  target,
  onSearch,
}: {
  name: string;
  color: string;
  seconds: number[];
  /** Saniye → metin (çizelge saati "7,5 sa" ya da süre "7sa 30dk"). */
  format: (secs: number) => string;
  periods: string[];
  max: number;
  /** Projenin haftalık hedefi (saniye): "bu hafta" sütununda ilerleme gösterilir. */
  target?: number;
  onSearch?: () => void;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const last = seconds.length - 1;
  // Ortalama, ilk süre görülen haftadan itibaren tamamlanmış haftalar: proje sonradan
  // başladıysa öncesindeki boş haftalar ortalamayı düşürmesin.
  const firstActive = seconds.findIndex((v) => v > 0);
  const done = firstActive < 0 ? [] : seconds.slice(firstActive, last);
  const avg = done.length ? done.reduce((a, b) => a + b, 0) / done.length : 0;
  const weekLabel = (i: number) => {
    const start = new Date(periods[i]);
    return `${formatDate(start)} – ${formatDate(addDays(start, 6))}`;
  };

  return (
    <li className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)_88px_88px] items-center gap-3 px-4 py-2.5">
      <span className="flex min-w-0 items-center gap-2">
        <i className="size-2 shrink-0 rounded-full" style={{ background: color }} />
        {onSearch ? (
          <button
            className="group flex min-w-0 items-center gap-1 text-left text-[13px] font-medium hover:underline"
            onClick={onSearch}
            title="Bu projenin pencerelerini ara"
          >
            <span className="truncate">{name}</span>
            <SearchIcon className="size-3 shrink-0 text-muted-foreground opacity-0 group-hover:opacity-100" />
          </button>
        ) : (
          <span className="truncate text-[13px] font-medium">{name}</span>
        )}
      </span>
      <span className="flex h-9 items-end gap-[2px]" onMouseLeave={() => setHover(null)}>
        {seconds.map((v, i) => (
          <span
            key={i}
            role="img"
            className="flex h-full min-w-0 flex-1 items-end"
            onMouseEnter={() => setHover(i)}
            aria-label={`${weekLabel(i)}: ${format(v)}`}
          >
            <span
              className={cn(
                "bar-grow-y block w-full rounded-t-[3px] transition-[height,opacity,transform] duration-200 ease-out",
                i === last && "opacity-45",
                hover !== null && hover !== i && "opacity-30",
                hover === i && "scale-y-[1.06] brightness-110",
              )}
              style={{
                height: v ? `${Math.max(6, (v / max) * 100)}%` : 0,
                background: color,
                animationDelay: `${Math.min(i * 15, 160)}ms`,
              }}
            />
          </span>
        ))}
      </span>
      {hover !== null ? (
        <span className="col-span-2 text-right text-xs tabular">
          <span className="text-muted-foreground">{hover === last ? "bu hafta" : weekLabel(hover)} · </span>
          {format(seconds[hover])}
        </span>
      ) : (
        <>
          <span className="text-right text-[13px] tabular">
            {format(seconds[last] ?? 0)}
            {target ? (
              <span className="block" title={`Haftalık hedef: ${format(target)}`}>
                <span className="text-[11px] text-muted-foreground">/ {format(target)}</span>
                <span className="mt-0.5 ml-auto block h-1 w-14 overflow-hidden rounded-full bg-muted">
                  <span
                    className="block h-full rounded-full"
                    style={{ width: `${Math.min(100, ((seconds[last] ?? 0) / target) * 100)}%`, background: color }}
                  />
                </span>
              </span>
            ) : null}
          </span>
          <span className="text-right text-[13px] text-muted-foreground tabular">{format(Math.round(avg))}</span>
        </>
      )}
    </li>
  );
}

/**
 * Sözleşme bütçeleri: her proje ve müşteri için kalan adam-günün dönem boyunca nasıl azaldığı
 * (haftalık süreden geriye doğru hesaplanır), kalan ve bu hızla kaç haftada biteceği.
 */
function BudgetSection({
  data,
  budgets,
  tags,
  clients,
  links,
  weeks,
}: {
  data: TrendsData;
  budgets: Budgets;
  tags: Map<string, Tag>;
  clients: Client[];
  links: Record<string, string>;
  weeks: number;
}) {
  const weeklyOf = (projectIds: string[]) =>
    data.periods.map((_, i) =>
      projectIds.reduce((sum, id) => sum + (data.projects.find((s) => s.id === id)?.seconds[i] ?? 0), 0),
    );
  const rows = [
    ...budgets.projects.map((u) => {
      const tag = tags.get(u.id);
      return { key: `p:${u.id}`, name: tag?.name ?? "Proje", color: tagColor(tag), usage: u, weekly: weeklyOf([u.id]) };
    }),
    ...budgets.clients.map((u) => ({
      key: `c:${u.id}`,
      name: clients.find((c) => c.id === u.id)?.name ?? "Müşteri",
      color: clientColor(clients, u.id),
      usage: u,
      weekly: weeklyOf(Object.keys(links).filter((p) => links[p] === u.id)),
    })),
  ].sort((a, b) => budgetRatio(b.usage) - budgetRatio(a.usage));
  return (
    <section className="space-y-2">
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)_88px_88px] items-end gap-3 px-4 text-[11px] text-muted-foreground">
        <span className="text-[13px] font-semibold text-foreground">Sözleşme bütçeleri</span>
        <span>Kalan adam-gün, son {weeks} hafta</span>
        <span className="text-right">Kalan</span>
        <span className="text-right" title="Süren hafta hariç son 4 haftanın ortalama hızıyla">
          Bu hızla
        </span>
      </div>
      <ul className="divide-y rounded-xl border bg-card shadow-xs">
        {rows.map(({ key, ...r }) => (
          <BurnRow key={key} {...r} periods={data.periods} dayHours={budgets.dayHours} />
        ))}
      </ul>
      <p className="px-1 text-xs text-muted-foreground">
        Bütçe bugüne kadar yazılan tüm süreyle kıyaslanır; bir adam-gün {String(budgets.dayHours).replace(".", ",")}{" "}
        saat (Zaman çizelgesi ayarı). Müşteri satırı bağlı projelerin toplamıdır.
      </p>
    </section>
  );
}

function BurnRow({
  name,
  color,
  usage,
  weekly,
  periods,
  dayHours,
}: {
  name: string;
  color: string;
  usage: BudgetUsage;
  weekly: number[];
  periods: string[];
  dayHours: number;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const [simPace, setSimPace] = useState<number | null>(null);
  const isMonthly = isMonthlyBudget(usage);
  const ratio = budgetRatio(usage);
  const remaining = usage.budgetSeconds - usage.usedSeconds;
  const days = (v: number) => formatDays(Math.abs(v), dayHours);
  const line = budgetState(usage) === "over" ? "var(--destructive)" : color;

  if (isMonthly) {
    const usedAg = usage.usedSeconds / ((dayHours || 8) * 3600);
    const budgetAg = usage.budgetSeconds / ((dayHours || 8) * 3600);
    const paceInfo = monthlyPace(usedAg, budgetAg);
    const paceLabel =
      paceInfo?.status === "over"
        ? "Aşıldı"
        : paceInfo?.status === "fast"
          ? "Hızlı"
          : paceInfo?.status === "slow"
            ? "Sakin"
            : "Dengede";
    return (
      <li className="space-y-1.5 px-4 py-2.5">
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)_88px_88px] items-center gap-3">
          <span className="flex min-w-0 items-center gap-2">
            <i className="size-2 shrink-0 rounded-full" style={{ background: color }} />
            <span className="min-w-0">
              <span className="flex items-center gap-1.5">
                <span className="truncate text-[13px] font-medium">{name}</span>
                <span className="shrink-0 rounded bg-muted px-1 py-px text-[10px] text-muted-foreground">Aylık</span>
              </span>
              <span className="block text-[11px] text-muted-foreground tabular">
                {days(usage.usedSeconds)} / {days(usage.budgetSeconds)} ag · %{Math.round(ratio * 100)}
              </span>
            </span>
          </span>
          <div className="space-y-1">
            <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="bar-grow-x h-full rounded-full transition-[width] duration-500 ease-[var(--ease-out-expo)]"
                style={{ width: `${Math.min(100, Math.max(ratio > 0 ? 3 : 0, ratio * 100))}%`, background: line }}
              />
            </div>
            {paceInfo && <p className="truncate text-[11px] text-muted-foreground">{paceInfo.message}</p>}
          </div>
          <span className={cn("text-right text-[13px] tabular", remaining < 0 && "text-destructive")}>
            {remaining < 0 ? `−${days(remaining)}` : days(remaining)} ag
          </span>
          <span className="text-right text-[13px] text-muted-foreground">{paceLabel}</span>
        </div>
      </li>
    );
  }

  const points = burnDown(usage.budgetSeconds, usage.usedSeconds, weekly);
  const top = Math.max(usage.budgetSeconds, ...points);
  const bottom = Math.min(0, ...points);
  const y = (v: number) => 34 - ((v - bottom) / Math.max(1, top - bottom)) * 32;
  const x = (i: number) => (i / Math.max(1, points.length - 1)) * 100;
  const left = weeksLeft(remaining, weekly);
  const remainingDays = Math.max(0, remaining / (dayHours * 3600));
  const actualPace = left && left > 0 ? Math.min(5, Math.max(0.25, Math.round((remainingDays / left) * 4) / 4)) : 1;
  const pace = simPace ?? actualPace;
  const simWeeks = remainingDays > 0 && pace > 0 ? remainingDays / pace : null;
  const finishDate = simWeeks !== null ? formatDate(addDays(today(), Math.round(simWeeks * 7))) : null;
  const status = (v: number) => `${days(v)} ag ${v < 0 ? "aşıldı" : "kaldı"}`;
  // Nokta 0 dönemin başı, i. nokta (i-1). haftanın sonu; son nokta şimdi.
  const pointLabel = (i: number) =>
    i === 0
      ? `${formatDate(new Date(periods[0]))} başı`
      : i === points.length - 1
        ? "şimdi"
        : `${formatDate(addDays(new Date(periods[i - 1]), 6))} sonu`;
  return (
    <li className="space-y-2 px-4 py-2.5">
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)_88px_88px] items-center gap-3">
        <span className="flex min-w-0 items-center gap-2">
          <i className="size-2 shrink-0 rounded-full" style={{ background: color }} />
          <span className="min-w-0">
            <span className="block truncate text-[13px] font-medium">{name}</span>
            <span className="block text-[11px] text-muted-foreground tabular">
              {days(usage.usedSeconds)} / {days(usage.budgetSeconds)} ag · %{Math.round(budgetRatio(usage) * 100)}
            </span>
          </span>
        </span>
        <span className="relative h-9" onMouseLeave={() => setHover(null)}>
          <svg viewBox="0 0 100 36" preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible">
            {bottom < 0 && (
              <line
                x1={0}
                x2={100}
                y1={y(0)}
                y2={y(0)}
                stroke="var(--border)"
                strokeDasharray="2 2"
                vectorEffect="non-scaling-stroke"
              />
            )}
            <polyline
              points={points.map((v, i) => `${x(i)},${y(v)}`).join(" ")}
              pathLength={1}
              fill="none"
              stroke={line}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
              className="line-draw"
            />
          </svg>
          {hover !== null && (
            <i
              className="pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-card transition-[left,top] duration-100 ease-out"
              style={{ left: `${x(hover)}%`, top: `${(y(points[hover]) / 36) * 100}%`, background: line }}
            />
          )}
          <span className="absolute inset-0 flex">
            {points.map((v, i) => (
              <span
                key={i}
                role="img"
                className="h-full flex-1"
                onMouseEnter={() => setHover(i)}
                aria-label={`${pointLabel(i)}: ${status(v)}`}
              />
            ))}
          </span>
        </span>
        {hover !== null ? (
          <span className="col-span-2 text-right text-xs tabular">
            <span className="text-muted-foreground">{pointLabel(hover)} · </span>
            {status(points[hover])}
          </span>
        ) : (
          <>
            <span className={cn("text-right text-[13px] tabular", remaining < 0 && "text-destructive")}>
              {remaining < 0 ? `−${days(remaining)}` : days(remaining)} ag
            </span>
            <span className="text-right text-[13px] text-muted-foreground tabular">
              {left === null ? "—" : left < 1 ? "<1 hafta" : `~${Math.round(left)} hafta`}
            </span>
          </>
        )}
      </div>
      {remaining > 0 && (
        <div className="flex flex-wrap items-center gap-2.5 rounded-lg bg-muted/35 px-2.5 py-1.5 text-[11px] text-muted-foreground">
          <span>Simülatör:</span>
          <input
            type="range"
            min={0.25}
            max={5}
            step={0.25}
            value={pace}
            onChange={(e) => setSimPace(Number(e.target.value))}
            aria-label={`${name} haftalık çalışma hızı`}
            className="h-1.5 w-28 accent-primary"
          />
          <span className="font-medium text-foreground tabular">{pace.toFixed(2).replace(".", ",")} ag/hafta</span>
          {simWeeks !== null && finishDate && (
            <span className="tabular">
              → <b className="text-foreground">{finishDate}</b> (~{simWeeks < 1 ? "<1" : Math.round(simWeeks)} hafta)
            </span>
          )}
          {simPace !== null && (
            <button
              type="button"
              onClick={() => setSimPace(null)}
              className="ml-auto underline underline-offset-2 hover:text-foreground"
            >
              gerçek hıza dön
            </button>
          )}
        </div>
      )}
    </li>
  );
}

const ANALYST_PRESETS = [
  "Son 3 ayda en verimli günüm",
  "Bu ay en verimli saatim",
  "Hangi müşteri en çok toplantı yiyor",
  "Geçen aya göre değişim",
  "Bu ay derin odak oranım",
  "Bu ay en çok hangi uygulama",
];

/** Sıfır maliyetli, %100 yerel SQLite analisti: Eğilimler sayfasından tek tıkla veya yazarak soru sor. */
function LocalAnalystBar() {
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<SmartAnswer | null>(null);
  const [loading, setLoading] = useState(false);
  const [miss, setMiss] = useState(false);
  const latest = useLatest();

  const ask = useCallback(
    async (q: string) => {
      const trimmed = q.trim();
      if (!trimmed) return;
      const current = latest();
      setQuestion(trimmed);
      setLoading(true);
      setMiss(false);
      try {
        const res = await answerSmartQuery(trimmed);
        if (!current()) return;
        setAnswer(res);
        setMiss(!res);
      } catch {
        if (!current()) return;
        setAnswer(null);
        setMiss(true);
      } finally {
        if (current()) setLoading(false);
      }
    },
    [latest],
  );

  return (
    <div className="space-y-2.5 rounded-xl border bg-card/80 px-4 py-3 shadow-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Sparkles className="size-3.5 text-primary" />
          Yerel Analist
        </span>
        <span className="rounded-full bg-success/12 px-2 py-0.5 text-[10px] font-medium text-success">
          %100 yerel · ücretsiz
        </span>
        <form
          className="flex min-w-52 flex-1 items-center gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            void ask(question);
          }}
        >
          <input
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="Verine sor: son 3 ayda en verimli günüm, hangi müşteri en çok toplantı yiyor…"
            aria-label="Yerel analiste soru sor"
            className="h-7 min-w-0 flex-1 rounded-md border bg-background px-2.5 text-xs outline-none focus:ring-2 focus:ring-ring/40"
          />
          <Button type="submit" size="sm" variant="outline" className="h-7 px-2.5 text-xs" disabled={loading}>
            {loading ? "…" : "Sor"}
          </Button>
        </form>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {ANALYST_PRESETS.map((p) => (
          <button
            key={p}
            type="button"
            onClick={() => void ask(p)}
            className="rounded-full border border-border/70 bg-muted/40 px-2.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:bg-primary/10 hover:text-foreground"
          >
            {p}
          </button>
        ))}
      </div>
      {answer && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/25 bg-primary/8 px-3 py-2">
          <div className="min-w-0">
            <div className="text-[11px] font-medium text-primary">{answer.title}</div>
            {answer.detail && <div className="text-[11px] text-muted-foreground">{answer.detail}</div>}
          </div>
          <div className="shrink-0 text-sm font-semibold text-foreground tabular">{answer.value}</div>
        </div>
      )}
      {miss && !loading && (
        <p className="text-[11px] text-muted-foreground">
          Bu soruya yerel veriyle doğrudan yanıt çıkarılamadı — yukarıdaki örneklerden birini deneyebilirsin.
        </p>
      )}
    </div>
  );
}
