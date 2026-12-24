import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RotateCw } from "lucide-react";
import { api, type AppStatus, type Tag, type TrackingStatus } from "./api";
import { appCommands } from "./appCommands";
import { ANCHOR_KEY as TS_ANCHOR_KEY, MODE_KEY as TS_MODE_KEY } from "./pages/timesheet/shared";
import ReportView from "./components/ReportView";
import { Sidebar, useSidebarBadges } from "./components/Sidebar";
import Toolbar from "./components/Toolbar";
import { Toaster } from "./components/Toaster";
import { CommandPalette, type Command } from "./components/CommandPalette";
import { Button } from "./components/ui/button";
import { cn } from "./lib/utils";
import {
  addDays,
  addMonths,
  daysInMonth,
  formatMonth,
  formatWeek,
  isoDate,
  parseIsoDate,
  startOfMonth,
  startOfWeek,
  today,
} from "./lib/dates";
import { friendlyError, notifyChanged, toast, undoLatest, useChanged } from "./lib/feedback";
import { activeProjects } from "./lib/tags";
import { prefetchInsights, type Period } from "./lib/insights";
import { prefetchClientReport } from "./pages/ClientReport";
import type { TrendKind } from "./pages/Trends";
import { findUnassignedBlocksToAutoRoute } from "./lib/microProjects";
import { applyPlatform, useTheme, type ThemePref } from "./lib/theme";
import { useUpdate } from "./lib/useUpdate";
import type { Mode, View } from "./lib/views";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { HistoryDialog } from "./components/HistoryDialog";
import { AssignRecentDialog } from "./components/AssignRecentDialog";
import type { SearchState } from "./pages/Search";
import type { ReviewRange } from "./pages/Review";
import Today from "./pages/Today";

// Açılış görünümleri (Gün raporu, Bugün) hemen; öteki sayfalar ilk açıldıklarında yüklenir:
// pencere tek büyük dosyayı ayrıştırmayı beklemeden açılsın.
// Karşılama yalnızca ilk açılışta (ya da izin geri alınınca) gerekir.
const Onboarding = lazy(() => import("./Onboarding"));
const TagsPage = lazy(() => import("./pages/TagsPage"));
const ClientsPage = lazy(() => import("./pages/ClientsPage"));
const ProjectsPage = lazy(() => import("./pages/ProjectsPage"));
const Search = lazy(() => import("./pages/Search"));
const Trends = lazy(() => import("./pages/Trends"));
const BudgetsPage = lazy(() => import("./pages/BudgetsPage"));
const Timesheet = lazy(() => import("./pages/Timesheet"));
const Review = lazy(() => import("./pages/Review"));
const Settings = lazy(() => import("./pages/Settings"));
import { savedReportDate, saveReportDate, savedStartView } from "./lib/startView";
import { useTauriEvent } from "./lib/useTauriEvent";

type AnalysisView = "trends" | "clients" | "projects" | "budgets" | "client-report";
const ANALYSIS_VIEWS = new Set<View>(["trends", "clients", "projects", "budgets", "client-report"]);
const isAnalysisView = (v: View): v is AnalysisView => ANALYSIS_VIEWS.has(v);

const TREND_RAIL: { id: TrendKind; label: string }[] = [
  { id: "projects", label: "Proje bazlı" },
  { id: "micro", label: "Alt projeler" },
  { id: "categories", label: "Kategoriler" },
  { id: "rhythm", label: "Ritim" },
];

const TITLES: Partial<Record<View, string>> = {
  home: "Bugün",
  review: "Gözden geçir",
  timesheet: "Zaman çizelgesi",
  trends: "Analiz · Eğilimler",
  "client-report": "Analiz · Aylık rapor",
  budgets: "Analiz · Bütçeler",
  search: "Ara",
  clients: "Analiz · Müşteriler",
  projects: "Analiz · Projeler",
  categories: "Kategoriler",
  settings: "Ayarlar",
};

const longDate = new Intl.DateTimeFormat("tr-TR", { weekday: "long", day: "numeric", month: "long", year: "numeric" });

export default function App() {
  const [status, setStatus] = useState<AppStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  useTheme(status?.theme ?? "system");

  const refreshSeqRef = useRef(0);
  const refresh = useCallback(() => {
    const seq = ++refreshSeqRef.current;
    setError(null);
    api.status().then(
      (s) => {
        if (seq !== refreshSeqRef.current) return;
        applyPlatform(s.platform, s.effect);
        setStatus(s);
      },
      (e) => {
        if (seq !== refreshSeqRef.current) return;
        setError(friendlyError(e));
      },
    );
  }, []);

  useEffect(refresh, [refresh]);

  if (error)
    return (
      <main data-tauri-drag-region className="grid h-full place-items-center bg-background p-6">
        <div className="max-w-sm space-y-4 text-center">
          <img src="/icon.png" alt="" className="mx-auto size-12 opacity-80" />
          <div>
            <p className="text-[15px] font-semibold">Kum açılamadı</p>
            <p className="mt-1 text-[13px] text-muted-foreground selectable">{error}</p>
          </div>
          <Button onClick={refresh}>
            <RotateCw /> Tekrar dene
          </Button>
        </div>
      </main>
    );
  if (!status) return <Splash />;
  if (!status.onboarded || !status.accessibility)
    return (
      <>
        <Suspense fallback={<Splash />}>
          <Onboarding status={status} onChange={refresh} />
        </Suspense>
        {/* Karşılamadaki hatalar da bildirimle görünsün. */}
        <Toaster />
      </>
    );
  return <Shell status={status} refresh={refresh} />;
}

/** Açılırken (durum gelene kadar) boş pencere yerine. */
function Splash() {
  return (
    <main data-tauri-drag-region className="grid h-full place-items-center bg-background">
      <img src="/icon.png" alt="" className="size-14 animate-pulse" />
    </main>
  );
}

function Shell({ status, refresh }: { status: AppStatus; refresh: () => void }) {
  const [view, setView] = useState<View>(savedStartView);
  const [lastAnalysis, setLastAnalysis] = useState<AnalysisView>("trends");
  const [trendKind, setTrendKind] = useState<TrendKind>("projects");
  const [analysisPeriod, setAnalysisPeriod] = useState<Period>("week");
  // Analiz hub'ında son açık sekmeyi hatırla ve Müşteri Raporu'nu arka planda ısıt.
  useEffect(() => {
    if (!isAnalysisView(view)) return;
    setLastAnalysis(view);
    prefetchInsights(analysisPeriod);
    prefetchClientReport();
  }, [view, analysisPeriod]);
  // Gözden geçir bir aralıkla açılabilir (raporda bakılan dönem); kenar çubuğundan açılınca kendi dönemi.
  const [reviewRange, setReviewRange] = useState<ReviewRange | null>(null);
  const openReview = (range: ReviewRange | null = null) => {
    setReviewRange(range);
    setView("review");
  };
  useEffect(() => {
    if (view !== "review") setReviewRange(null);
  }, [view]);
  // Ayarlar başka bir sayfadan belirli bir bölümle açılabilir (zaman çizelgesi → Bağlantılar).
  const [settingsSection, setSettingsSection] = useState<string | null>(null);
  const openSettings = (section: string | null = null) => {
    setSettingsSection(section);
    setView("settings");
  };
  // Arama görünümden çıkınca kaybolmasın.
  const [search, setSearch] = useState<SearchState>({ query: "", days: 30 });
  // Projeler sayfasında açık proje (Müşteriler'den ya da Eğilimler → Alt projeler'den gidince); sayfadan çıkınca kapanır.
  const [openProject, setOpenProject] = useState<string | null>(null);
  const [openProjectTab, setOpenProjectTab] = useState<"overview" | "micro" | "blocks" | "settings">("overview");
  useEffect(() => {
    if (view !== "projects") {
      setOpenProject(null);
      setOpenProjectTab("overview");
    }
  }, [view]);
  // Kenar çubuğu rozetleri (bekleyen öneriler, atanmamış süre, aktarılmamış günler).
  const badges = useSidebarBadges(view);
  const onSuggestions = badges.onSuggestions;
  // Son bakılan gün, hafta ve ay; sayfadan çıkıp girince ya da uygulama yeniden açılınca korunur.
  const [day, setDay] = useState(() => savedReportDate("day") ?? isoDate(today()));
  const [week, setWeek] = useState(() => savedReportDate("week") ?? isoDate(startOfWeek(today())));
  const [month, setMonth] = useState(() => savedReportDate("month") ?? isoDate(startOfMonth(today())));
  useEffect(() => saveReportDate("day", day), [day]);
  useEffect(() => saveReportDate("week", week), [week]);
  useEffect(() => saveReportDate("month", month), [month]);
  const [tracking, setTracking] = useState<TrackingStatus>(status.tracking);
  const [update, setUpdate] = useUpdate();
  const [palette, setPalette] = useState(false);
  const [tsKey, setTsKey] = useState(0);
  const [history, setHistory] = useState(false);
  /** "Son süreyi ata" açık mı; kısayoldan ya da menü çubuğundan açıldıysa `outside`. */
  const [assignRecent, setAssignRecent] = useState<{ outside: boolean } | null>(null);
  const [dailyHours, setDailyHours] = useState(8);
  const [syncWarning, setSyncWarning] = useState<string | null>(null);
  const lastSyncOkAt = useRef<string | null>(null);

  // Uygulama genelinde arka plan otomatik yönlendirme: tanımlı alt projelerle kesin eşleşen
  // projesiz onaylı blokları kullanıcıya sormadan doğrudan ilgili projeye atar.
  const autoRouteBusyRef = useRef(false);
  const autoRoutePendingRef = useRef(false);
  const autoRouteSeenRef = useRef(new Set<string>());
  const runAutoRoute = useCallback(() => {
    if (autoRouteBusyRef.current) {
      autoRoutePendingRef.current = true;
      return;
    }
    autoRouteBusyRef.current = true;
    autoRoutePendingRef.current = false;
    api
      .microProjects()
      .catch(() => ({}) as Record<string, import("./api").MicroProject[]>)
      .then(async (allMicro) => {
        const hasAnyMicro = Object.values(allMicro).some((list) => list.length > 0);
        if (!hasAnyMicro) return;
        const from = addDays(today(), -180);
        const to = addDays(today(), 1);
        const [taxonomy, blocks] = await Promise.all([
          api.taxonomy().catch(() => null),
          api.getPlan(from.toISOString(), to.toISOString()).catch(() => []),
        ]);
        if (blocks.length === 0) return;
        const projectNames = new Map<string, string>();
        for (const t of taxonomy?.tags ?? []) {
          if (t.kind === "project" && !t.archived) projectNames.set(t.id, t.name);
        }
        const groups = findUnassignedBlocksToAutoRoute(blocks, allMicro, projectNames)
          .map((g) => ({
            ...g,
            blockIds: g.blockIds.filter((id) => !autoRouteSeenRef.current.has(id)),
          }))
          .filter((g) => g.blockIds.length > 0);
        if (groups.length === 0) return;
        let totalMoved = 0;
        const movedProjects: string[] = [];
        for (const g of groups) {
          const moved = await api.assignPlanBlocksProject(g.blockIds, g.projectId).catch(() => -1);
          if (moved >= 0) {
            for (const id of g.blockIds) autoRouteSeenRef.current.add(id);
          }
          if (moved > 0) {
            totalMoved += moved;
            movedProjects.push(g.projectName);
          }
        }
        if (totalMoved > 0) {
          notifyChanged();
          toast(`${totalMoved} projesiz blok otomatik olarak ${movedProjects.join(", ")} projesine atandı`);
        }
      })
      .finally(() => {
        autoRouteBusyRef.current = false;
        if (autoRoutePendingRef.current) {
          autoRoutePendingRef.current = false;
          runAutoRoute();
        }
      });
  }, []);
  useEffect(runAutoRoute, [runAutoRoute]);
  useChanged(runAutoRoute);
  const loadGoals = useCallback(() => {
    api.goals().then(
      (g) => setDailyHours(g.dailyHours),
      () => {},
    );
  }, []);
  useEffect(() => {
    loadGoals();
    api.syncStatus().then(
      (s) => {
        setSyncWarning(s.schemaWarning ?? null);
        if (s.last?.ok) lastSyncOkAt.current = s.last.at;
      },
      () => {},
    );
  }, [loadGoals]);
  useChanged(loadGoals);
  useTauriEvent(api.onSync, (s) => {
    if (!s) return;
    setSyncWarning(s.schemaWarning ?? null);
    if (s.last?.ok && s.last.at !== lastSyncOkAt.current) {
      lastSyncOkAt.current = s.last.at;
      notifyChanged();
    }
  });
  useTauriEvent(api.onChanged, notifyChanged);
  useTauriEvent(api.onSettingsChanged, () => {
    refresh();
    loadGoals();
    notifyChanged();
  });
  // Açılıştan kısa süre sonra Müşteriler, Projeler ve Eğilimler önbelleğini arka planda ısıt.
  useEffect(() => {
    const id = setTimeout(() => {
      prefetchInsights("month");
      void import("./pages/ClientsPage");
      void import("./pages/ProjectsPage");
      void import("./pages/Trends").then((m) => m.prefetchTrends(8));
    }, 1200);
    return () => clearTimeout(id);
  }, []);
  const [projects, setProjects] = useState<Tag[]>([]);
  useEffect(() => {
    if (palette)
      api.taxonomy().then(
        (t) => setProjects(activeProjects(t.tags)),
        () => {},
      );
  }, [palette]);
  const isMac = status.platform === "macos";

  useTauriEvent(api.onStatus, setTracking);
  useTauriEvent(api.onAutoLearnedRule, (r) => {
    notifyChanged();
    toast(`Otomatik kural öğrenildi: “${r.pattern}” → ${r.projectName}`, {
      tone: "success",
      undo: r.undo,
    });
  });

  async function togglePause() {
    const paused = !tracking.paused;
    try {
      await api.setPaused(paused);
      // Beklerken gelen durum güncellemesini ezmemek için güncel değerin üzerine yaz.
      setTracking((t) => ({ ...t, paused }));
    } catch {
      /* durum olayı doğru değeri yeniden getirir */
    }
  }

  const shift = (iso: string, n: number) => isoDate(addDays(parseIsoDate(iso), n));
  const [nowIso, setNowIso] = useState(() => isoDate(today()));
  const todayIso = nowIso;
  const thisWeek = isoDate(startOfWeek(parseIsoDate(nowIso)));
  const thisMonth = isoDate(startOfMonth(parseIsoDate(nowIso)));
  const dayDate = parseIsoDate(day);

  // Gece yarısı geçince (uygulama açık kaldıysa) güncel günü/haftayı/ayı otomatik ilerlet.
  useEffect(() => {
    const checkMidnight = () => {
      const next = isoDate(today());
      if (next === nowIso) return;
      const prevWeek = isoDate(startOfWeek(parseIsoDate(nowIso)));
      const prevMonth = isoDate(startOfMonth(parseIsoDate(nowIso)));
      const nextDate = parseIsoDate(next);
      setDay((d) => (d === nowIso ? next : d));
      setWeek((w) => (w === prevWeek ? isoDate(startOfWeek(nextDate)) : w));
      setMonth((m) => (m === prevMonth ? isoDate(startOfMonth(nextDate)) : m));
      setNowIso(next);
      notifyChanged();
    };
    const id = window.setInterval(checkMidnight, 60_000);
    const onVis = () => document.visibilityState === "visible" && checkMidnight();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [nowIso]);

  // Seçili dönem bugünü içeriyor mu? ("Bugün" düğmesi pasif.)
  const atCurrent =
    view === "day"
      ? day === todayIso
      : view === "week"
        ? week === thisWeek
        : view === "month"
          ? month === thisMonth
          : true;

  // Gelecek de gezilebilir: takvimdeki yaklaşan toplantılar görünsün.
  function step(n: number) {
    if (view === "day") setDay(shift(day, n));
    else if (view === "week") setWeek(shift(week, 7 * n));
    else if (view === "month") setMonth(isoDate(addMonths(parseIsoDate(month), n)));
  }

  function goToday() {
    const now = today();
    const nIso = isoDate(now);
    const nWeek = isoDate(startOfWeek(now));
    const nMonth = isoDate(startOfMonth(now));
    if (nIso !== nowIso) setNowIso(nIso);
    if (view === "day" || view === "week" || view === "month") {
      setDay(nIso);
      setWeek(nWeek);
      setMonth(nMonth);
    } else {
      setDay(nIso);
      setView("day");
    }
  }

  function selectMode(m: Mode) {
    if (m === "week") setWeek(isoDate(startOfWeek(dayDate)));
    if (m === "month") {
      // Bu hafta seçiliyse bugünün ayı (hafta önceki aydan başlasa bile).
      const ref = view === "week" ? (week === thisWeek ? today() : parseIsoDate(week)) : dayDate;
      setMonth(isoDate(startOfMonth(ref)));
    }
    setView(m);
  }

  const isTextEditing = () => {
    const el = document.activeElement as HTMLElement | null;
    if (!el) return false;
    if (el.tagName === "TEXTAREA" || el.isContentEditable) return true;
    if (el.tagName === "INPUT") {
      const type = (el as HTMLInputElement).type;
      return !["button", "checkbox", "radio", "submit", "reset", "range", "color"].includes(type);
    }
    return false;
  };

  /** Menüden, menü çubuğundan, bildirimden ya da kısayoldan gelen sayfa isteği. */
  function navigate(target: string) {
    switch (target) {
      case "palette":
        return setPalette(true);
      case "history":
        return setHistory(true);
      case "undo":
        if (isTextEditing()) {
          document.execCommand("undo");
          return;
        }
        void undoLatest();
        return;
      case "assign-recent":
        return setAssignRecent({ outside: true });
      case "day":
      case "week":
      case "month":
        return selectMode(target);
      case "today":
        return goToday();
      case "last-week":
        setWeek(isoDate(addDays(startOfWeek(today()), -7)));
        return setView("week");
      case "settings":
        return openSettings();
      case "home":
      case "review":
      case "timesheet":
      case "search":
      case "trends":
      case "client-report":
      case "projects":
      case "categories":
      case "clients":
      case "budgets":
        return setView(target);
    }
  }
  useTauriEvent(api.onNavigate, navigate);
  // Soğuk açılışta (örn. kum:// URL ile) arayüz dinleyicisi hazır olmadan gelen yönlendirme.
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  useEffect(() => {
    api.takePendingNav().then(
      (target) => target && navigateRef.current(target),
      () => {},
    );
  }, []);

  // Klavye: ←/→ önceki/sonraki dönem, T bugün, 1/2/3 Gün/Hafta/Ay, / arama;
  // ⌘K palet, ⌘F arama, ⌘, ayarlar, ⌘1…5 sayfalar (Mac'te menü de aynı isteği gönderir).
  const onKeyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  onKeyRef.current = (e: KeyboardEvent) => {
    if (e.defaultPrevented) return;
    const mod = e.metaKey || e.ctrlKey;
    const modalOpen =
      palette || history || assignRecent !== null || Boolean(document.querySelector("[role=dialog][aria-modal=true]"));
    // ⌥⌘Z / Ctrl+Alt+Z: değişiklik geçmişi (Mac'te Düzen menüsü de aynı isteği gönderir).
    if (mod && e.altKey && e.code === "KeyZ") {
      if (modalOpen && !history) return;
      e.preventDefault();
      setHistory(true);
      return;
    }
    // ⌘Z / Ctrl+Z: en son değişikliği geri al (metin alanında veya modal açıkken tetiklenmez).
    if (mod && !e.altKey && !e.shiftKey && e.code === "KeyZ") {
      if (modalOpen || isTextEditing()) return;
      e.preventDefault();
      void undoLatest();
      return;
    }
    if (e.altKey) return;
    if (mod) {
      const target = (
        {
          k: "palette",
          f: "search",
          ",": "settings",
          "1": "day",
          "2": "week",
          "3": "month",
          "4": "timesheet",
          "5": "review",
          t: "today",
        } as Record<string, string>
      )[e.key.toLowerCase()];
      if (!target || e.shiftKey) return;
      if (target === "palette") {
        if (modalOpen && !palette) return;
        e.preventDefault();
        setPalette((v) => !v);
        return;
      }
      if (modalOpen) return;
      // Ayarlar sayfasında ⌘F / Ctrl+F sayfa içi ayar aramasına gider.
      if (target === "search" && view === "settings") return;
      e.preventDefault();
      navigate(target);
      return;
    }
    const el = e.target as HTMLElement | null;
    if (el?.closest("input, textarea, select, [contenteditable], [role=dialog], [role=listbox], [role=menu]")) return;
    const report = view === "day" || view === "week" || view === "month";
    if (report && e.key === "1") selectMode("day");
    else if (report && e.key === "2") selectMode("week");
    else if (report && e.key === "3") selectMode("month");
    else if (report && e.key === "ArrowLeft") step(-1);
    else if (report && e.key === "ArrowRight") step(1);
    else if (report && (e.key === "t" || e.key === "T")) goToday();
    else if (e.key === "/") setView("search");
    else return;
    e.preventDefault();
  };
  useEffect(() => {
    const listener = (e: KeyboardEvent) => onKeyRef.current(e);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  async function changeTheme(t: ThemePref) {
    await api.setTheme(t).catch(() => {});
    refresh();
  }

  async function changeIcon(icon: AppStatus["appIcon"]) {
    await api.setAppIcon(icon).catch(() => {});
    refresh();
  }

  const commands = useMemo<Command[]>(
    () =>
      appCommands({
        selectMode,
        setView,
        goToday,
        openAssignRecent: () => setAssignRecent({ outside: false }),
        openHistory: () => setHistory(true),
        paused: tracking.paused,
        togglePause,
        changeTheme,
        changeIcon,
        isMac,
        projects,
        searchProject: (name) => {
          setSearch({ query: name, days: 30 });
          setView("search");
        },
      }),
    // Palet açıkken güncel durum yeterli; her çizimde yeniden kurmak ucuz.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tracking.paused, projects, day, week, month, view, isMac],
  );

  const title =
    view === "day"
      ? capitalize(longDate.format(dayDate))
      : view === "week"
        ? formatWeek(parseIsoDate(week))
        : capitalize(formatMonth(parseIsoDate(month)));

  return (
    <div className="flex h-full">
      <Sidebar
        isMac={isMac}
        view={view}
        badges={badges}
        onView={(next) => {
          setOpenProject(null);
          setView(next === "trends" && !isAnalysisView(view) ? lastAnalysis : next);
        }}
        onMode={selectMode}
        onSettings={() => openSettings()}
        onOpenSync={() => openSettings("senkronizasyon")}
        onPalette={() => setPalette(true)}
        update={update}
        onUpdate={setUpdate}
        tracking={tracking}
        dailyHours={dailyHours}
        onTogglePause={togglePause}
      />

      <main className="flex min-w-0 flex-1 flex-col bg-background mica:bg-background/75">
        {syncWarning && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/12 px-4 py-1.5 text-xs text-amber-900 dark:text-amber-200">
            <span className="min-w-0 flex-1">{syncWarning}</span>
            <button
              type="button"
              onClick={() => openSettings("senkronizasyon")}
              className="shrink-0 rounded bg-amber-500/20 px-2 py-0.5 font-medium hover:bg-amber-500/30"
            >
              Eşitleme ayarları
            </button>
          </div>
        )}
        <ErrorBoundary resetKey={view}>
          <Suspense fallback={<div className="flex-1" />}>
            {view === "day" || view === "week" || view === "month" ? (
              <ReportView
                mode={view}
                start={view === "day" ? day : view === "week" ? week : month}
                title={title}
                onMode={selectMode}
                onPrev={() => step(-1)}
                onNext={() => step(1)}
                onToday={atCurrent ? null : goToday}
                onSelectDay={(iso) => {
                  setDay(iso);
                  setView("day");
                }}
                onPickDate={(iso) => {
                  if (view === "week") setWeek(isoDate(startOfWeek(parseIsoDate(iso))));
                  else setDay(iso);
                }}
                onReview={() =>
                  openReview(
                    view === "day"
                      ? { start: day, days: 1 }
                      : view === "week"
                        ? { start: week, days: 7 }
                        : { start: month, days: daysInMonth(parseIsoDate(month)) },
                  )
                }
              />
            ) : view === "home" ? (
              // Bugün üst çubuğu kendisi çizer.
              <Today
                tracking={tracking}
                onTogglePause={togglePause}
                onOpenDay={(iso) => {
                  setDay(iso);
                  setView("day");
                }}
                onReview={openReview}
                onNavigate={setView}
              />
            ) : view === "timesheet" ? (
              // Zaman çizelgesi üst çubuğu kendisi çizer (dönem ve görünüm denetimleriyle).
              <Timesheet
                key={tsKey}
                onOpenDay={(iso) => {
                  setDay(iso);
                  setView("day");
                }}
                onReviewDay={(iso) => openReview({ start: iso, days: 1 })}
                onOpenSettings={openSettings}
              />
            ) : isAnalysisView(view) ? (
              <>
                <Toolbar title={TITLES[view] ?? "Analiz"} />
                <div className="flex min-h-0 flex-1 overflow-hidden">
                  <aside
                    role="tablist"
                    aria-label="Analiz bölümleri"
                    className="w-44 shrink-0 space-y-4 overflow-y-auto border-r border-border/70 bg-sidebar/35 p-2.5"
                  >
                    <div className="space-y-0.5">
                      <div className="px-2 pb-1 text-[11px] font-semibold text-muted-foreground">Eğilimler</div>
                      {TREND_RAIL.map((item) => {
                        const active = view === "trends" && trendKind === item.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            role="tab"
                            aria-selected={active}
                            onClick={() => {
                              setOpenProject(null);
                              setTrendKind(item.id);
                              setView("trends");
                            }}
                            className={cn(
                              "flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                              active
                                ? "bg-primary/14 font-medium text-foreground"
                                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                            )}
                          >
                            <span className="truncate">{item.label}</span>
                          </button>
                        );
                      })}
                    </div>
                    <div className="space-y-0.5">
                      <div className="px-2 pb-1 text-[11px] font-semibold text-muted-foreground">Müşteriler</div>
                      {[
                        { id: "clients" as const, label: "Özet" },
                        { id: "client-report" as const, label: "Aylık rapor" },
                      ].map((item) => {
                        const active = view === item.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            role="tab"
                            aria-selected={active}
                            onClick={() => {
                              setOpenProject(null);
                              setView(item.id);
                            }}
                            className={cn(
                              "flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                              active
                                ? "bg-primary/14 font-medium text-foreground"
                                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                            )}
                          >
                            <span className="truncate">{item.label}</span>
                          </button>
                        );
                      })}
                    </div>
                    <div className="space-y-0.5 border-t border-border/60 pt-3">
                      {[
                        {
                          id: "projects" as const,
                          label: "Projeler",
                          badge: badges.suggestions.projects || undefined,
                        },
                        { id: "budgets" as const, label: "Bütçeler" },
                      ].map((item) => {
                        const active = view === item.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            role="tab"
                            aria-selected={active}
                            onClick={() => {
                              setOpenProject(null);
                              setView(item.id);
                            }}
                            className={cn(
                              "flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                              active
                                ? "bg-primary/14 font-medium text-foreground"
                                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                            )}
                          >
                            <span className="truncate">{item.label}</span>
                            {item.badge && (
                              <span className="rounded-full bg-primary/15 px-1.5 text-[10px] font-semibold text-primary tabular">
                                {item.badge}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </aside>
                  <div key={`${view}:${trendKind}`} className="page-enter min-w-0 flex-1 overflow-y-auto">
                    {view === "trends" && (
                      <Trends
                        kind={trendKind}
                        onKind={setTrendKind}
                        hideKindTabs
                        onAddProject={() => setView("projects")}
                        onOpenProjectMicro={(id) => {
                          setOpenProjectTab("micro");
                          setOpenProject(id);
                          setView("projects");
                        }}
                        onSearch={(query) => {
                          setSearch({ query, days: 30 });
                          setView("search");
                        }}
                      />
                    )}
                    {view === "budgets" && (
                      <BudgetsPage
                        onOpenClients={() => setView("clients")}
                        onOpenProject={(id) => {
                          setView("projects");
                          setOpenProject(id);
                        }}
                      />
                    )}
                    {(view === "clients" || view === "client-report") && (
                      <ClientsPage
                        period={analysisPeriod}
                        onPeriod={setAnalysisPeriod}
                        subtab={view === "client-report" ? "report" : "overview"}
                        onOpenProjects={() => setView("projects")}
                        onOpenProject={(id) => {
                          setView("projects");
                          setOpenProject(id);
                        }}
                      />
                    )}
                    {view === "projects" && (
                      <ProjectsPage
                        period={analysisPeriod}
                        onPeriod={setAnalysisPeriod}
                        open={openProject}
                        initialTab={openProjectTab}
                        onOpen={(id, tab) => {
                          setOpenProjectTab(id ? (tab ?? "overview") : "overview");
                          setOpenProject(id);
                        }}
                        onSuggestions={onSuggestions}
                      />
                    )}
                  </div>
                </div>
              </>
            ) : (
              <>
                <Toolbar title={TITLES[view] ?? ""} />
                <div key={view} className="page-enter flex-1 overflow-y-auto">
                  {view === "review" && (
                    <Review
                      key={reviewRange ? `${reviewRange.start}/${reviewRange.days}` : "own"}
                      range={reviewRange}
                      onOpenTimesheet={() => setView("timesheet")}
                      onOpenProjects={() => setView("projects")}
                    />
                  )}
                  {view === "search" && (
                    <Search
                      state={search}
                      onChange={setSearch}
                      onSelectDay={(iso) => {
                        setDay(iso);
                        setView("day");
                      }}
                    />
                  )}
                  {view === "categories" && <TagsPage key="category" kind="category" onSuggestions={onSuggestions} />}
                  {view === "settings" && <Settings status={status} onChange={refresh} section={settingsSection} />}
                </div>
              </>
            )}
          </Suspense>
        </ErrorBoundary>
      </main>
      <CommandPalette
        open={palette}
        onClose={() => setPalette(false)}
        commands={commands}
        projects={projects}
        defaultDay={view === "day" ? day : undefined}
        onOpenDay={(iso) => {
          setDay(iso);
          setView("day");
        }}
        onOpenTimesheetDay={(iso) => {
          try {
            localStorage.setItem(TS_ANCHOR_KEY, iso);
            localStorage.setItem(TS_MODE_KEY, "day");
          } catch {
            /* depolama kapalı */
          }
          setTsKey((k) => k + 1);
          setView("timesheet");
        }}
        onSearch={(query) => {
          setSearch({ query, days: 30 });
          setView("search");
        }}
      />
      <HistoryDialog open={history} onClose={() => setHistory(false)} />
      <AssignRecentDialog
        open={assignRecent !== null}
        fromOutside={assignRecent?.outside ?? false}
        onClose={() => setAssignRecent(null)}
      />
      <Toaster />
    </div>
  );
}

function capitalize(s: string) {
  return s.charAt(0).toLocaleUpperCase("tr-TR") + s.slice(1);
}
