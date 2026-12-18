import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Building2,
  Command as CommandIcon,
  FileSpreadsheet,
  FolderKanban,
  House,
  Inbox,
  Pause,
  Play,
  ReceiptText,
  RefreshCw,
  Search as SearchIcon,
  Settings2,
  Tags,
  TrendingUp,
  Wallet,
} from "lucide-react";
import { api, formatDuration, type Suggestions, type SyncStatus, type TrackingStatus, type UpdateStatus } from "../api";
import { isoDate, formatTime, parseIsoDate, startOfWeek, today } from "../lib/dates";
import { useChanged } from "../lib/feedback";
import { useLatest } from "../lib/latest";
import { useTauriEvent } from "../lib/useTauriEvent";
import { UNASSIGNED_MIN } from "../lib/timesheet";
import { cn } from "../lib/utils";
import type { Mode, View } from "../lib/views";
import { Button } from "./ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { UpdateCard } from "./UpdateCard";
import { WhatsNewCard } from "./WhatsNewCard";

const shortMonthFmt = new Intl.DateTimeFormat("tr-TR", { month: "short" });

/** ISO-8601 hafta numarası (1–53). */
function isoWeekNumber(d: Date): number {
  const utc = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  return Math.ceil(((+utc - +yearStart) / 86_400_000 + 1) / 7);
}

const REPORTS: { id: Mode; label: string; key: string; top: (d: Date) => string }[] = [
  { id: "day", label: "Gün", key: "1", top: (d) => String(d.getDate()) },
  { id: "week", label: "Hafta", key: "2", top: (d) => `H${isoWeekNumber(d)}` },
  {
    id: "month",
    label: "Ay",
    key: "3",
    top: (d) => {
      const m = shortMonthFmt.format(d).replace(/\.$/, "");
      return m.charAt(0).toLocaleUpperCase("tr") + m.slice(1);
    },
  },
];

export type SidebarBadges = {
  suggestions: { projects: number; categories: number };
  /** Bu haftanın atanmamış süresi (saniye). */
  unassigned: number;
  /** Bu hafta aktarılmamış gün sayısı. */
  pendingDays: number;
  /** Bu hafta aktarılmamış gün tarihleri (YYYY-MM-DD). */
  pendingDates: string[];
  /** Sayfa öneri listesini yeniden yükleyince rozeti de günceller. */
  onSuggestions: (s: Suggestions) => void;
};

/**
 * Kenar çubuğu rozetleri: bekleyen öneriler, bu haftanın atanmamış süresi ve aktarılmamış
 * günleri. Görünüm değişince, bir düzenleme olunca ve saatte bir yenilenir.
 */
export function useSidebarBadges(_view: View): SidebarBadges {
  const [suggestionCount, setSuggestionCount] = useState({ projects: 0, categories: 0 });
  const onSuggestions = useCallback(
    (s: Suggestions) => setSuggestionCount({ projects: s.projects.length, categories: s.categories.length }),
    [],
  );
  // Kenar çubuğu rozetleri: bu haftanın atanmamış süresi ve aktarılmamış günleri.
  const [unassigned, setUnassigned] = useState(0);
  const [pendingDates, setPendingDates] = useState<string[]>([]);
  const begin = useLatest();
  const refreshBadges = useCallback(() => {
    const current = begin();
    api.suggestions().then(
      (s) => current() && onSuggestions(s),
      () => {},
    );
    Promise.all([api.unassigned(isoDate(startOfWeek(today())), 7), api.taxonomy()]).then(
      ([u, tax]) => {
        if (!current()) return;
        const hasProjects = tax.tags.some((t) => t.kind === "project" && !t.archived);
        const secs = u.totalSeconds;
        setUnassigned(hasProjects && secs >= UNASSIGNED_MIN ? secs : 0);
      },
      () => {},
    );
    api.pendingTimesheetDays().then(
      (d) => {
        if (!current()) return;
        const todayIso = isoDate(today());
        setPendingDates(d.filter((day) => day < todayIso));
      },
      () => {},
    );
  }, [begin, onSuggestions]);
  // Sayfa geçişlerinde değil, yalnızca açılışta, veri değiştiğinde (`useChanged`) ve saatte bir yenile.
  useEffect(() => {
    refreshBadges();
    const id = setInterval(refreshBadges, 3600_000);
    return () => clearInterval(id);
  }, [refreshBadges]);
  useChanged(refreshBadges);
  return {
    suggestions: suggestionCount,
    unassigned,
    pendingDays: pendingDates.length,
    pendingDates,
    onSuggestions,
  };
}

/** Ana pencerenin kenar çubuğu: sayfalar, rozetler, güncelleme ve canlı kart. */
export function Sidebar({
  isMac,
  view,
  badges,
  onView,
  onMode,
  onSettings,
  onOpenSync,
  onPalette,
  update,
  onUpdate,
  tracking,
  dailyHours,
  onTogglePause,
}: {
  isMac: boolean;
  view: View;
  badges: SidebarBadges;
  onView: (v: View) => void;
  onMode: (m: Mode) => void;
  onSettings: () => void;
  onOpenSync: () => void;
  onPalette: () => void;
  update: UpdateStatus | null;
  onUpdate: (s: UpdateStatus) => void;
  tracking: TrackingStatus;
  dailyHours: number;
  onTogglePause: () => void;
}) {
  return (
    <aside className="flex w-[216px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground material:bg-transparent">
      {/* macOS'ta pencere düğmeleri bu şeridin üstünde durur; Windows'ta yerel başlık
          çubuğu ad ve simgeyi zaten gösterir, burada tekrarlanmaz. */}
      <div data-tauri-drag-region className={cn("shrink-0", isMac ? "h-[52px]" : "h-3.5")} />
      <button
        onClick={onPalette}
        className="mx-2.5 mb-3 flex h-7 items-center gap-2 rounded-md border border-sidebar-border bg-background/60 px-2 text-xs text-muted-foreground shadow-xs transition-colors outline-none hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 dark:bg-white/5 dark:hover:bg-white/10"
      >
        <SearchIcon className="size-3.5" />
        <span className="flex-1 text-left">Ara ya da git…</span>
        <kbd className="flex items-center gap-0.5 rounded bg-muted px-1 text-[10px] font-medium">
          {isMac ? <CommandIcon className="size-2.5" /> : "Ctrl+"}K
        </kbd>
      </button>
      <nav className="flex flex-1 flex-col gap-4 overflow-y-auto px-2.5 pt-1">
        <div role="group" aria-label="Takvim görünümü" className="grid grid-cols-3 gap-1.5">
          {REPORTS.map((r) => {
            const active = view === r.id;
            const now = today();
            return (
              <button
                key={r.id}
                type="button"
                onClick={() => onMode(r.id)}
                aria-current={active ? "page" : undefined}
                title={`${r.label} (${isMac ? "⌘" : "Ctrl+"}${r.key})`}
                className={cn(
                  "flex flex-col items-center justify-center rounded-lg border py-1.5 transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                  active
                    ? "border-primary/70 bg-primary/12 text-foreground shadow-2xs"
                    : "border-sidebar-border/80 bg-background/45 text-sidebar-foreground/75 hover:bg-sidebar-accent hover:text-foreground dark:bg-white/5 dark:hover:bg-white/10",
                )}
              >
                <span aria-hidden className="text-xs leading-none font-bold tabular">
                  {r.top(now)}
                </span>
                <span className="mt-1 text-[10.5px] leading-none font-medium">{r.label}</span>
              </button>
            );
          })}
        </div>
        <NavSection title="Çalışma">
          <NavItem icon={<House />} active={view === "home"} onClick={() => onView("home")}>
            Bugün
          </NavItem>
          <NavItem
            icon={<FileSpreadsheet />}
            active={view === "timesheet"}
            onClick={() => onView("timesheet")}
            badge={badges.pendingDays ? `${badges.pendingDays}g` : undefined}
            badgeTitle={
              badges.pendingDates.length > 0
                ? `Bu hafta gönderilmemiş günler: ${badges.pendingDates
                    .map((d) => parseIsoDate(d).toLocaleDateString("tr-TR", { day: "numeric", month: "short" }))
                    .join(", ")}`
                : "Bu hafta aktarılmamış gün"
            }
            tone="brand"
          >
            Zaman çizelgesi
          </NavItem>
          <NavItem
            icon={<Inbox />}
            active={view === "review"}
            onClick={() => onView("review")}
            badge={badges.unassigned >= 60 ? shortDuration(badges.unassigned) : undefined}
            badgeTitle="Bu hafta projeye atanmamış süre"
            tone="brand"
          >
            Gözden geçir
          </NavItem>
        </NavSection>
        <NavSection title="Analiz">
          <NavItem icon={<TrendingUp />} active={view === "trends"} onClick={() => onView("trends")}>
            Eğilimler
          </NavItem>
          <NavItem icon={<SearchIcon />} active={view === "search"} onClick={() => onView("search")}>
            Ara
          </NavItem>
        </NavSection>
        <NavSection title="Müşteri & Finans">
          <NavItem icon={<Building2 />} active={view === "clients"} onClick={() => onView("clients")}>
            Müşteriler
          </NavItem>
          <NavItem
            icon={<FolderKanban />}
            active={view === "projects"}
            onClick={() => onView("projects")}
            badge={badges.suggestions.projects || undefined}
            badgeTitle="Bekleyen proje önerisi"
          >
            Projeler
          </NavItem>
          <NavItem icon={<Wallet />} active={view === "budgets"} onClick={() => onView("budgets")}>
            Bütçeler
          </NavItem>
          <NavItem icon={<ReceiptText />} active={view === "client-report"} onClick={() => onView("client-report")}>
            Müşteri raporu
          </NavItem>
        </NavSection>
        <NavSection title="Yapılandırma">
          <NavItem
            icon={<Tags />}
            active={view === "categories"}
            onClick={() => onView("categories")}
            badge={badges.suggestions.categories || undefined}
            badgeTitle="Bekleyen kategori önerisi"
          >
            Kategoriler
          </NavItem>
          <NavItem icon={<Settings2 />} active={view === "settings"} onClick={onSettings}>
            Ayarlar
          </NavItem>
        </NavSection>
      </nav>
      <div className="space-y-2 p-2.5">
        <WhatsNewCard />
        <UpdateCard status={update} onStatus={onUpdate} />
        <SyncPill onOpenSync={onOpenSync} />
        <LiveCard tracking={tracking} dailyHours={dailyHours} onToggle={onTogglePause} />
        {update?.current && (
          <div className="px-1 text-center font-mono text-[11px] text-sidebar-foreground/75 tabular">
            Kum v{update.current}
          </div>
        )}
      </div>
    </aside>
  );
}

/** Rozet için kısa süre: "45dk", "3sa", "12sa". */
function shortDuration(secs: number) {
  return secs >= 3600 ? `${Math.floor(secs / 3600)}sa` : `${Math.floor(secs / 60)}dk`;
}

function NavSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-0.5">
      <div className="px-2 pb-1 text-[11px] font-semibold text-muted-foreground">{title}</div>
      {children}
    </div>
  );
}

function NavItem({
  icon,
  active,
  onClick,
  badge,
  badgeTitle,
  tone,
  children,
}: {
  icon: ReactNode;
  active: boolean;
  onClick: () => void;
  /** Sağda küçük rozet (örn. bekleyen öneri sayısı, atanmamış süre). */
  badge?: number | string;
  badgeTitle?: string;
  /** "brand": rozet kum renginde (dikkat isteyen iş). */
  tone?: "brand";
  children: ReactNode;
}) {
  const label = typeof children === "string" ? children : undefined;
  return (
    <button
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      // Rozet yalnızca bir sayı ya da süre: ekran okuyucu adı (görünen ad) ve ardından rozetin ne
      // olduğunu duyar.
      aria-description={label && badge ? `${badgeTitle ?? "rozet"}: ${badge}` : undefined}
      title={label}
      className={cn(
        "group/nav relative flex h-7 w-full items-center gap-2 rounded-md px-2 text-[13px] transition-[color,background-color,transform] duration-150 outline-none active:scale-[0.985] focus-visible:ring-2 focus-visible:ring-ring/50 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:transition-colors",
        active
          ? "bg-sidebar-accent font-medium [&_svg]:text-primary"
          : "hover:bg-sidebar-accent/50 [&_svg]:text-muted-foreground hover:[&_svg]:text-foreground/80",
      )}
    >
      {active && (
        <span
          className="nav-indicator absolute top-1.5 bottom-1.5 left-0 w-[3px] rounded-full bg-primary"
          aria-hidden
        />
      )}
      {icon}
      {/* Dar kenar çubuğunda ad tek satırda kalır, sığmazsa kısalır (iki satıra bölünüp ortalanmaz). */}
      <span className="min-w-0 flex-1 truncate text-left">{children}</span>
      {!!badge && (
        <span
          title={badgeTitle}
          aria-hidden
          className={cn(
            "shrink-0 rounded-full px-1.5 text-[10px] leading-4 font-semibold tabular",
            tone === "brand" ? "bg-brand text-white shadow-sm shadow-brand-2/30" : "bg-primary/15 text-primary",
          )}
        >
          {badge}
        </span>
      )}
    </button>
  );
}

/** Kenar çubuğunun altında: şu an ne takip ediliyor, bugünkü toplam ve hedef, duraklat. */
function LiveCard({
  tracking,
  dailyHours,
  onToggle,
}: {
  tracking: TrackingStatus;
  dailyHours: number;
  onToggle: () => void;
}) {
  const [menu, setMenu] = useState(false);
  const project = tracking.paused || tracking.needsPermission ? null : (tracking.current?.project ?? null);
  const state = tracking.paused
    ? "Duraklatıldı"
    : tracking.needsPermission
      ? "İzin gerekli"
      : tracking.current
        ? tracking.current.appName
        : "Boşta";
  const live = !tracking.paused && !tracking.needsPermission && !!tracking.current;
  const goal = dailyHours * 3600;
  const ratio = goal > 0 ? Math.min(1, tracking.todaySeconds / goal) : 0;
  return (
    <div
      className={cn(
        "rounded-xl border border-sidebar-border bg-background/70 p-2.5 shadow-xs [--live-bg:var(--background)] dark:bg-white/5 dark:[--live-bg:#232325]",
        live && "live-border",
      )}
    >
      <div className="flex items-start gap-2">
        <span className="relative mt-[5px] flex size-2 shrink-0">
          {live && <span className="absolute inline-flex size-full animate-ping rounded-full bg-success opacity-60" />}
          <span
            className={cn(
              "relative inline-flex size-2 rounded-full",
              live ? "bg-success" : tracking.paused ? "bg-amber-500" : "bg-muted-foreground/50",
            )}
          />
        </span>
        <div className="min-w-0 flex-1">
          {project ? (
            <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium" title={`Proje: ${project.name}`}>
              <i className="size-2 shrink-0 rounded-full" style={{ background: `var(--c${project.color})` }} />
              <span className="min-w-0 truncate">{project.name}</span>
              <span className="shrink-0 font-normal text-muted-foreground tabular">
                · {formatDuration(project.secondsToday)}
              </span>
            </div>
          ) : (
            <div className="truncate text-xs font-medium">{state}</div>
          )}
          {tracking.paused && tracking.pausedUntil && (
            <div className="text-[11px] text-muted-foreground tabular">
              Devam: {formatTime(new Date(tracking.pausedUntil))}
            </div>
          )}
          {live && (project || tracking.current?.title) && (
            <div className="truncate text-[11px] text-muted-foreground" title={tracking.current?.title || undefined}>
              {project
                ? [tracking.current?.appName, tracking.current?.title].filter(Boolean).join(" — ")
                : tracking.current?.title}
            </div>
          )}
        </div>
      </div>
      <div className="mt-2 flex items-end justify-between">
        <div>
          <div className="text-[11px] text-muted-foreground">Bugün</div>
          <div className="text-[17px] leading-tight font-semibold tracking-tight tabular">
            {formatDuration(tracking.todaySeconds)}
          </div>
        </div>
        {tracking.paused ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="outline"
                size="icon-sm"
                className="rounded-full"
                onClick={onToggle}
                aria-label="Devam et"
              >
                <Play className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Takibe devam et</TooltipContent>
          </Tooltip>
        ) : (
          <Popover open={menu} onOpenChange={setMenu}>
            <PopoverTrigger asChild>
              <Button variant="outline" size="icon-sm" className="rounded-full" aria-label="Duraklat" title="Duraklat">
                <Pause className="size-3.5" />
              </Button>
            </PopoverTrigger>
            <PopoverContent side="top" align="end" className="w-44 p-1">
              {PAUSE_OPTIONS.map(([label, minutes]) => (
                <button
                  key={label}
                  className="flex h-7 w-full items-center rounded-md px-2 text-left text-xs outline-none hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50"
                  onClick={() => {
                    setMenu(false);
                    if (minutes === "forever") onToggle();
                    else api.pauseFor(minutes).catch(() => {});
                  }}
                >
                  {label}
                </button>
              ))}
            </PopoverContent>
          </Popover>
        )}
      </div>
      {goal > 0 && (
        <div
          className="mt-2 h-1 overflow-hidden rounded-full bg-muted"
          title={`Günlük hedef: ${formatDuration(goal)} · %${Math.round(ratio * 100)}`}
        >
          <div
            className={cn(
              "h-full rounded-full transition-[width] duration-700",
              ratio >= 1 ? "bg-success" : "bg-brand",
            )}
            style={{ width: `${ratio * 100}%` }}
          />
        </div>
      )}
    </div>
  );
}

/** Duraklatma seçenekleri: dakika, `null` yarına kadar, "forever" süresiz. */
const PAUSE_OPTIONS: [string, number | null | "forever"][] = [
  ["15 dakika", 15],
  ["1 saat", 60],
  ["Yarına kadar", null],
  ["Ben devam ettirene kadar", "forever"],
];

function relativeSyncTime(iso: string, nowMs: number): string {
  const secs = Math.max(0, Math.floor((nowMs - new Date(iso).getTime()) / 1000));
  if (secs < 45) return "şimdi";
  if (secs < 3600) return `${Math.floor(secs / 60)} dk önce`;
  if (secs < 86_400) return `${Math.floor(secs / 3600)} sa önce`;
  return `${Math.floor(secs / 86_400)} gün önce`;
}

/** Yan menüde canlı eşitleme durumu: tıklayınca anında eşitler (şema uyarısı varsa Ayarlar'ı açar). */
function SyncPill({ onOpenSync }: { onOpenSync: () => void }) {
  const [sync, setSync] = useState<SyncStatus | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [syncing, setSyncing] = useState(false);
  const syncTimer = useRef<number | null>(null);

  useEffect(() => {
    api.syncStatus().then(setSync, () => {});
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      clearInterval(id);
      if (syncTimer.current !== null) window.clearTimeout(syncTimer.current);
    };
  }, []);

  useTauriEvent(api.onSync, (s) => {
    if (syncTimer.current !== null) {
      window.clearTimeout(syncTimer.current);
      syncTimer.current = null;
    }
    if (s) setSync(s);
    setNow(Date.now());
    setSyncing(false);
  });

  if (!sync || !sync.configured || !sync.email) return null;

  const failed = sync.last && !sync.last.ok;
  const schemaWarn = !!sync.schemaWarning;
  const rtConnected = !!sync.realtime?.connected;
  const dotClass = failed ? "bg-destructive" : schemaWarn || sync.realtime?.error ? "bg-amber-500" : "bg-emerald-500";
  const label = failed
    ? "Eşitleme hatası"
    : schemaWarn
      ? "Şema güncellemesi"
      : sync.last
        ? `Eşitli · ${relativeSyncTime(sync.last.at, now)}`
        : "Eşitleniyor…";
  const detail = [
    sync.schemaWarning,
    sync.last?.message,
    rtConnected ? "Anında eşitleme bağlı" : sync.realtime?.error ? `Anında eşitleme: ${sync.realtime.error}` : null,
  ]
    .filter(Boolean)
    .join(" — ");

  const onClick = () => {
    if (schemaWarn) {
      onOpenSync();
      return;
    }
    if (syncing) return;
    setSyncing(true);
    if (syncTimer.current !== null) window.clearTimeout(syncTimer.current);
    syncTimer.current = window.setTimeout(() => {
      syncTimer.current = null;
      setSyncing(false);
    }, 6_000);
    api.syncNow().catch(() => {
      if (syncTimer.current !== null) {
        window.clearTimeout(syncTimer.current);
        syncTimer.current = null;
      }
      setSyncing(false);
    });
  };

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onClick}
          className="flex w-full items-center gap-2 rounded-lg border border-sidebar-border/80 bg-background/50 px-2.5 py-1.5 text-left text-[11px] text-muted-foreground transition-colors hover:bg-background hover:text-foreground dark:bg-white/[0.04] dark:hover:bg-white/[0.08]"
        >
          <span className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
          <span className="min-w-0 flex-1 truncate tabular">{label}</span>
          <RefreshCw className={cn("size-3 shrink-0 opacity-60", syncing && "animate-spin opacity-100")} />
        </button>
      </TooltipTrigger>
      <TooltipContent side="right" className="max-w-64 text-xs">
        <p className="font-medium">{sync.email}</p>
        {detail && <p className="mt-0.5 text-muted-foreground">{detail}</p>}
        <p className="mt-1 text-[10px] opacity-75">
          {schemaWarn ? "Ayarları açmak için tıkla" : "Şimdi eşitlemek için tıkla"}
        </p>
      </TooltipContent>
    </Tooltip>
  );
}
