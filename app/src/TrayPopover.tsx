import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow, LogicalSize } from "@tauri-apps/api/window";
import {
  BookmarkPlus,
  Check,
  ChevronDown,
  ClockArrowDown,
  Download,
  ExternalLink,
  FileSpreadsheet,
  Inbox,
  Laptop,
  LoaderCircle,
  Pause,
  Pin,
  Play,
  RefreshCw,
  Search,
} from "lucide-react";
import { api, formatDuration, NO_PROJECT, type Client, type PlanBlock, type Tag, type TrackingStatus } from "./api";
import { GoalRing } from "./components/Summary";
import { Button } from "./components/ui/button";
import { addDays, formatTime, isoDate, today } from "./lib/dates";
import { useLatest } from "./lib/latest";
import { useAnimatedNumber } from "./lib/motion";
import { draw, fromApi, MIN, toApi } from "./lib/plan";
import { FILTER_MIN, projectGroups, readRecent, rememberRecent } from "./lib/projectOptions";
import { activeProjects, tagColor, tagMap } from "./lib/tags";
import { useTheme, type ThemePref } from "./lib/theme";
import { useTauriEvent } from "./lib/useTauriEvent";
import { useUpdate } from "./lib/useUpdate";

/**
 * Menü çubuğu ikonuna sol tıklayınca açılan mini panel (320×410):
 * bugünkü onaylı zaman bloklarının özeti ve hedef halkası, anlık takip ve projeye atama,
 * tek tıkla duraklatma ve hızlı geçişler.
 */
export default function TrayPopover() {
  const [tracking, setTracking] = useState<TrackingStatus | null>(null);
  const [theme, setTheme] = useState<ThemePref>("system");
  const [dailyHours, setDailyHours] = useState(8);
  const [plan, setPlan] = useState<{ dayStart: number; dayEnd: number; blocks: PlanBlock[] } | null>(null);
  const [tagList, setTagList] = useState<Tag[]>([]);
  const [clients, setClients] = useState<Client[]>([]);
  const [projectClients, setProjectClients] = useState<Record<string, string>>({});
  const [pickerOpen, setPickerOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [retro, setRetro] = useState<0 | 15 | 30>(0);
  const [blockNote, setBlockNote] = useState("");
  const [savedUntil, setSavedUntil] = useState<{ key: string; ms: number } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [recent, setRecent] = useState(readRecent);
  const [syncing, setSyncing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [update, setUpdate] = useUpdate();
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const shellRef = useRef<HTMLDivElement>(null);
  const lastHeight = useRef(0);
  const lastDay = useRef(isoDate(today()));
  const pickerRef = useRef<HTMLDivElement>(null);
  const noticeTimer = useRef<number | null>(null);
  const syncTimer = useRef<number | null>(null);
  const begin = useLatest();

  const flash = useCallback((msg: string) => {
    setNotice(msg);
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => {
      setNotice(null);
      noticeTimer.current = null;
    }, 2500);
  }, []);

  useTheme(theme);

  const load = useCallback(async () => {
    const current = begin();
    const start = today();
    const end = addDays(start, 1);
    const day = isoDate(start);
    if (day !== lastDay.current) {
      lastDay.current = day;
      setPlan(null);
    }
    const [st, goals, blocks, tax] = await Promise.all([
      api.status().catch(() => null),
      api.goals().catch(() => null),
      api.getPlan(start.toISOString(), end.toISOString()).catch(() => null),
      api.taxonomy().catch(() => null),
    ]);
    if (!current()) return;
    if (st) {
      setTracking(st.tracking);
      setTheme(st.theme);
    }
    if (goals) setDailyHours(goals.dailyHours);
    if (blocks) setPlan({ dayStart: +start, dayEnd: +end, blocks });
    if (tax) {
      setTagList(tax.tags);
      setClients(tax.clients);
      setProjectClients(tax.projectClients);
    }
  }, []);

  useEffect(() => {
    void load();
    const onFocus = () => {
      setRecent(readRecent());
      setNowMs(Date.now());
      void load();
    };
    const onBlur = () => {
      setPickerOpen(false);
      setFilter("");
      setRetro(0);
    };
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      window.clearInterval(timer);
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
      if (syncTimer.current !== null) window.clearTimeout(syncTimer.current);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  }, [load]);

  useEffect(() => {
    if (!pickerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPickerOpen(false);
        setFilter("");
      }
    };
    const onDown = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setPickerOpen(false);
        setFilter("");
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [pickerOpen]);

  useTauriEvent(api.onStatus, (s) => setTracking(s));
  useTauriEvent(api.onSync, () => {
    if (syncTimer.current !== null) {
      window.clearTimeout(syncTimer.current);
      syncTimer.current = null;
    }
    setSyncing(false);
    void load();
  });
  useTauriEvent(api.onChanged, () => void load());
  useTauriEvent(api.onSettingsChanged, () => void load());

  // İçerik değiştikçe popover pencere yüksekliğini içeriğe göre daralt / genişlet (boşluk kalmasın).
  useEffect(() => {
    const el = shellRef.current;
    if (!el) return;
    const syncSize = () => {
      const floor = pickerOpen ? 430 : 260;
      const target = Math.max(floor, Math.min(480, Math.ceil(el.getBoundingClientRect().height)));
      if (Math.abs(target - lastHeight.current) < 2) return;
      lastHeight.current = target;
      void getCurrentWindow()
        .setSize(new LogicalSize(328, target))
        .catch(() => {});
    };
    syncSize();
    const ro = new ResizeObserver(syncSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [pickerOpen]);

  const tags = useMemo(() => tagMap(tagList), [tagList]);
  const projects = useMemo(() => activeProjects(tagList), [tagList]);
  const filterable = projects.length >= FILTER_MIN;
  const groups = useMemo(
    () =>
      projectGroups(projects, {
        clients,
        projectClients,
        recent,
        filter: filterable ? filter : "",
      }),
    [projects, clients, projectClients, recent, filterable, filter],
  );
  const firstMatch = useMemo(() => groups.flatMap((g) => g.projects)[0] ?? null, [groups]);

  // Yalnızca bugün onaylanıp kaydedilmiş zaman bloklarının (projeli) istatistiği.
  const { totalSeconds, topProjects } = useMemo(() => {
    if (!plan) return { totalSeconds: 0, topProjects: [] as { id: string; seconds: number }[] };
    const byProject = new Map<string, number>();
    let total = 0;
    for (const b of plan.blocks) {
      if (!b.projectId || b.projectId === NO_PROJECT || !tags.has(b.projectId)) continue;
      const a = Math.max(Date.parse(b.start), plan.dayStart);
      const z = Math.min(Date.parse(b.end), plan.dayEnd);
      const secs = Math.max(0, Math.round((z - a) / 1000));
      if (secs <= 0) continue;
      total += secs;
      byProject.set(b.projectId, (byProject.get(b.projectId) ?? 0) + secs);
    }
    const top = [...byProject.entries()]
      .map(([id, seconds]) => ({ id, seconds }))
      .sort((a, b) => b.seconds - a.seconds)
      .slice(0, 3);
    return { totalSeconds: total, topProjects: top };
  }, [plan, tags]);
  const maxProj = topProjects[0]?.seconds || 1;
  const animatedTotal = useAnimatedNumber(totalSeconds, 420);
  const target = dailyHours * 3600;
  const ratio = target > 0 ? totalSeconds / target : 0;
  const paused = tracking?.paused ?? false;
  const cur = paused || tracking?.needsPermission ? null : (tracking?.current ?? null);
  const pinned = Boolean(cur?.project && tracking?.stickyProjectId === cur.project.id);
  const curSessionKey = cur?.project ? `${cur.project.id}:${cur.startedAt ?? ""}` : null;
  const todayKey = isoDate(new Date(nowMs));
  const blockStartMs = useMemo(() => {
    if (!cur?.project) return null;
    const raw =
      pinned && tracking?.stickyStartedAt
        ? Date.parse(tracking.stickyStartedAt)
        : cur.startedAt
          ? Date.parse(cur.startedAt)
          : NaN;
    if (!Number.isFinite(raw)) return null;
    const floorMs = savedUntil && savedUntil.key === curSessionKey ? Math.max(raw, savedUntil.ms) : raw;
    return Math.max(+today(), floorMs);
  }, [cur, curSessionKey, pinned, savedUntil, todayKey, tracking?.stickyStartedAt]);
  const blockSeconds = blockStartMs !== null ? Math.max(0, Math.round((nowMs - blockStartMs) / 1000)) : 0;

  async function assignCurrent(projectId: string | null, retroMinutes: number | null = null) {
    if (busy || !cur) return;
    setBusy(true);
    setPickerOpen(false);
    setFilter("");
    const addMin = projectId && projectId !== NO_PROJECT ? (retroMinutes ?? (retro || null)) : null;
    setRetro(0);
    if (projectId !== cur.project?.id) setBlockNote("");
    try {
      if (projectId && projectId !== NO_PROJECT) {
        rememberRecent(projectId);
        setRecent(readRecent());
      }
      const ok = await api.assignCurrentProject(projectId, addMin).catch(() => false);
      setSavedUntil(null);
      setNowMs(Date.now());
      await load();
      if (ok && addMin) flash(`+${addMin} dk eklendi`);
    } finally {
      setBusy(false);
    }
  }

  async function saveCurrentBlock() {
    if (busy || !cur?.project || blockStartMs === null || blockSeconds < 5 * 60) return;
    setBusy(true);
    try {
      const start = today();
      const end = addDays(start, 1);
      const now = Date.now();
      const snap5 = 5 * MIN;
      const a = Math.max(+start, Math.floor(blockStartMs / snap5) * snap5);
      const b = Math.min(+end, Math.floor(now / snap5) * snap5);
      if (b - a < snap5) {
        flash("En az 5 dk gerekli");
        return;
      }
      const existing = (await api.getPlan(start.toISOString(), end.toISOString())).map(fromApi);
      const existingIds = new Set(existing.map((s) => s.id));
      const next = draw(existing, a, b, cur.project.id, blockNote.trim());
      const drawn = next.find((s) => !existingIds.has(s.id));
      if (!drawn) {
        flash("Bu aralık zaten kayıtlı");
        return;
      }
      const edited = await api.savePlan(start.toISOString(), end.toISOString(), next.map(toApi), [
        {
          start: new Date(drawn.start).toISOString(),
          end: new Date(drawn.end).toISOString(),
          projectId: cur.project.id,
        },
      ]);
      await api.labelUndo(edited.undo, `${cur.project.name} blok kaydedildi`).catch(() => {});
      if (pinned) {
        await api.advanceStickyStart(new Date(drawn.end).toISOString()).catch(() => {});
      }
      if (curSessionKey) setSavedUntil({ key: curSessionKey, ms: drawn.end });
      setBlockNote("");
      setNowMs(Date.now());
      await load();
      flash("Zaman bloğu kaydedildi");
    } catch {
      flash("Kaydedilemedi");
    } finally {
      setBusy(false);
    }
  }

  async function togglePause() {
    if (busy || tracking?.needsPermission) return;
    setBusy(true);
    try {
      await api.setPaused(!paused).catch(() => {});
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function pauseFor(minutes: number) {
    if (busy || tracking?.needsPermission) return;
    setBusy(true);
    try {
      await api.pauseFor(minutes).catch(() => {});
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function syncNow() {
    if (syncing) return;
    setSyncing(true);
    if (syncTimer.current !== null) window.clearTimeout(syncTimer.current);
    syncTimer.current = window.setTimeout(() => {
      syncTimer.current = null;
      setSyncing(false);
    }, 3000);
    try {
      await api.syncNow();
    } catch {
      if (syncTimer.current !== null) {
        window.clearTimeout(syncTimer.current);
        syncTimer.current = null;
      }
      setSyncing(false);
    }
  }

  async function checkOrInstallUpdate() {
    if (update?.ready) {
      if (installingUpdate) return;
      setInstallingUpdate(true);
      try {
        await api.installUpdate();
      } catch {
        flash("Güncelleme kurulamadı");
        setInstallingUpdate(false);
      }
      return;
    }
    if (checkingUpdate || update?.checking) return;
    setCheckingUpdate(true);
    try {
      const st = await api.checkUpdate();
      setUpdate(st);
      if (st.ready) flash(`v${st.available} hazır`);
      else if (st.available) flash(`v${st.available} indiriliyor…`);
      else if (st.error) flash("Güncelleme denetlenemedi");
      else flash("Uygulama güncel");
    } catch {
      flash("Güncelleme denetlenemedi");
    } finally {
      setCheckingUpdate(false);
    }
  }

  const updateBusy = checkingUpdate || !!update?.checking || installingUpdate;
  const updateDownloading = Boolean(update?.available && !update.ready && !update.error);

  return (
    <div ref={shellRef} className="w-screen bg-transparent p-1.5 select-none">
      <div className="flex max-h-[500px] w-full flex-col overflow-hidden rounded-xl border border-border/80 bg-popover/96 p-3.5 text-popover-foreground shadow-[0_4px_12px_rgba(0,0,0,0.18)] backdrop-blur-xl">
        {/* Üst özet: Bugünkü süre + hedef halkası */}
        <div className="flex shrink-0 items-center justify-between gap-2 pb-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
              <img src="/icon-kobalt.png" alt="" className="size-4 rounded-[4px]" />
              <span>Kum · Bugün</span>
            </div>
            <div className="mt-0.5 text-2xl leading-none font-semibold tracking-tight tabular">
              {formatDuration(Math.round(animatedTotal))}
            </div>
            <div className="mt-1 text-[11px] text-muted-foreground tabular">
              Hedef {dailyHours} sa · %{Math.min(999, Math.round(ratio * 100))}
            </div>
          </div>
          {target > 0 && <GoalRing ratio={ratio} target={target} />}
        </div>

        {/* Şu an takip edilen iş + projeye atama + duraklatma */}
        <div
          ref={pickerRef}
          className="relative shrink-0 space-y-1.5 rounded-lg border border-border/60 bg-muted/40 p-2"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="text-[10px] font-medium tracking-wide text-muted-foreground uppercase">Şu an</div>
              {tracking?.needsPermission ? (
                <div className="truncate text-xs font-medium text-amber-600 dark:text-amber-400">
                  Erişilebilirlik izni gerekli
                </div>
              ) : paused ? (
                <div className="truncate text-xs font-medium">
                  Duraklatıldı
                  {tracking?.pausedUntil && (
                    <span className="font-normal text-muted-foreground">
                      {" "}
                      · {formatTime(new Date(tracking.pausedUntil))}
                    </span>
                  )}
                </div>
              ) : cur ? (
                <>
                  <div className="mt-0.5 flex items-center gap-1.5">
                    {projects.length > 0 ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setPickerOpen((o) => !o);
                          setFilter("");
                        }}
                        title={
                          pinned
                            ? "Duraklatılana ya da boşta kalınana kadar bu projede sürer · değiştirmek için tıkla"
                            : cur.project
                              ? "Projeyi değiştir"
                              : "Şu anki oturumu projeye ata (duraklatılana ya da boşta kalınana kadar sürer)"
                        }
                        className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-transparent px-1 py-0.5 -ml-1 text-left text-xs font-semibold transition-colors hover:border-border/70 hover:bg-background/80 disabled:opacity-50"
                      >
                        {cur.project ? (
                          <>
                            <i
                              className="size-2 shrink-0 rounded-full"
                              style={{ background: `var(--c${cur.project.color})` }}
                            />
                            <span className="truncate">{cur.project.name}</span>
                            {pinned && <Pin className="size-2.5 shrink-0 text-primary" />}
                          </>
                        ) : (
                          <>
                            <span className="truncate text-muted-foreground">Projesiz</span>
                            <span className="shrink-0 rounded bg-primary/12 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                              Projeye ata
                            </span>
                          </>
                        )}
                        <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
                      </button>
                    ) : (
                      <div className="flex items-center gap-1.5 text-xs font-semibold">
                        <span className="truncate text-muted-foreground">Projesiz</span>
                      </div>
                    )}
                  </div>
                  <div className="truncate text-[11px] text-muted-foreground">
                    {cur.appName}
                    {cur.title && cur.title !== cur.appName ? ` · ${cur.title}` : ""}
                  </div>
                </>
              ) : (
                <div className="text-xs text-muted-foreground">Boşta</div>
              )}
            </div>
            {!tracking?.needsPermission && (
              <Button
                size="sm"
                variant={paused ? "default" : "outline"}
                className="h-7 shrink-0 px-2.5 text-xs"
                disabled={busy}
                onClick={togglePause}
              >
                {paused ? <Play className="size-3" /> : <Pause className="size-3" />}
                {paused ? "Devam" : "Duraklat"}
              </Button>
            )}
          </div>
          {!paused && !tracking?.needsPermission && cur?.project && (
            <>
              <input
                type="text"
                value={blockNote}
                maxLength={140}
                disabled={busy}
                onChange={(e) => setBlockNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && blockSeconds >= 5 * 60) {
                    e.preventDefault();
                    void saveCurrentBlock();
                  } else if (e.key === "Escape") {
                    setBlockNote("");
                    e.currentTarget.blur();
                  }
                }}
                placeholder="Blok notu (isteğe bağlı)…"
                aria-label="Zaman bloğu notu"
                className="h-6 w-full rounded-md border border-border/70 bg-background/80 px-2 text-[11px] outline-none placeholder:text-muted-foreground/75 focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
              />
              <div className="flex items-center justify-between gap-1.5 text-[11px]">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void assignCurrent(cur.project!.id, 15)}
                    title="Son 15 dakikayı da bu projeye ekle"
                    className="rounded border border-border/70 bg-background/70 px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                  >
                    +15 dk
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void assignCurrent(cur.project!.id, 30)}
                    title="Son 30 dakikayı da bu projeye ekle"
                    className="rounded border border-border/70 bg-background/70 px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                  >
                    +30 dk
                  </button>
                </div>
                <button
                  type="button"
                  disabled={busy || blockSeconds < 5 * 60}
                  onClick={() => void saveCurrentBlock()}
                  title={
                    blockSeconds < 5 * 60
                      ? "Zaman bloğu kaydetmek için en az 5 dk gerekli"
                      : `Bu oturumu (${formatDuration(blockSeconds)}) zaman bloğu olarak kaydet`
                  }
                  className="inline-flex items-center gap-1 rounded border border-primary/40 bg-primary/10 px-1.5 py-0.5 font-medium text-primary hover:bg-primary/15 disabled:border-border/60 disabled:bg-background/40 disabled:text-muted-foreground/60"
                >
                  <BookmarkPlus className="size-3 shrink-0" />
                  <span>
                    {blockSeconds >= 5 * 60 ? `Blok kaydet · ${formatDuration(blockSeconds)}` : "Blok kaydet"}
                  </span>
                </button>
              </div>
            </>
          )}
          {!paused && !tracking?.needsPermission && (
            <div className="flex items-center justify-between gap-1.5 text-[11px]">
              <div className="flex items-center gap-1.5">
                <span className="text-muted-foreground">Mola:</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => pauseFor(15)}
                  className="rounded border border-border/70 bg-background/70 px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                >
                  15 dk
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => pauseFor(60)}
                  className="rounded border border-border/70 bg-background/70 px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                >
                  1 saat
                </button>
              </div>
              {notice && <span className="truncate text-[10px] font-medium text-primary">{notice}</span>}
            </div>
          )}

          {/* Anlık oturum için açılır proje seçici (DOM içinde: macOS odağı kaybetmez) */}
          {pickerOpen && cur && (
            <div className="absolute inset-x-0 top-full z-20 mt-1.5 flex max-h-[210px] flex-col overflow-hidden rounded-lg border border-border bg-popover p-1 shadow-lg">
              <div className="mb-1 flex items-center justify-between gap-1 px-1 text-[10px]">
                <span className="text-muted-foreground">Geriye ekle:</span>
                <div className="flex items-center gap-1">
                  {([0, 15, 30] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setRetro(m)}
                      className={
                        retro === m
                          ? "rounded bg-primary/15 px-1.5 py-0.5 font-medium text-primary"
                          : "rounded px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                      }
                    >
                      {m === 0 ? "Şimdi" : `+${m} dk`}
                    </button>
                  ))}
                </div>
              </div>
              {filterable && (
                <div className="relative mb-1 flex items-center">
                  <Search className="pointer-events-none absolute left-2 size-3 text-muted-foreground" />
                  <input
                    type="search"
                    autoFocus
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && firstMatch) {
                        e.preventDefault();
                        void assignCurrent(firstMatch.id);
                      }
                    }}
                    placeholder="Proje ara…"
                    className="h-7 w-full rounded-md border border-border/70 bg-background pr-2 pl-6 text-xs outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring [&::-webkit-search-cancel-button]:hidden"
                  />
                </div>
              )}
              <div className="overflow-y-auto">
                {groups.length === 0 ? (
                  <div className="px-2 py-2 text-center text-[11px] text-muted-foreground">Eşleşen proje yok</div>
                ) : (
                  groups.map((g, i) => (
                    <div key={`${i}-${g.label ?? "all"}`} className={i > 0 ? "mt-1" : ""}>
                      {g.label && (
                        <div className="px-2 py-0.5 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
                          {g.label}
                        </div>
                      )}
                      {g.projects.map((p) => {
                        const selected = cur.project?.id === p.id;
                        return (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => void assignCurrent(p.id)}
                            className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-accent"
                          >
                            <i className="size-2 shrink-0 rounded-full" style={{ background: tagColor(p) }} />
                            <span className="min-w-0 flex-1 truncate">{p.name}</span>
                            {selected && <Check className="size-3 shrink-0 text-primary" />}
                          </button>
                        );
                      })}
                    </div>
                  ))
                )}
                {cur.project && !filter && (
                  <div className="mt-1 border-t border-border/60 pt-1">
                    <button
                      type="button"
                      onClick={() => void assignCurrent(NO_PROJECT)}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <i className="size-2 shrink-0 rounded-full bg-muted-foreground/40" />
                      <span>Projesiz</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Orta bölüm: diğer cihazlar + kayıtlı bloklar (içeriğe göre daralır, taşarsa yalnızca bu alan kayar) */}
        <div className="min-h-0 max-h-[168px] overflow-y-auto">
          {/* Başka cihazlarda son birkaç dakikadaki aktif çalışma */}
          {tracking?.otherDevices && tracking.otherDevices.length > 0 && (
            <div className="mt-1.5 space-y-1">
              {tracking.otherDevices.slice(0, 2).map((d) => (
                <div
                  key={d.deviceId}
                  className="flex items-center gap-1.5 rounded-md border border-border/50 bg-muted/30 px-2 py-1 text-[11px]"
                  title={`${d.deviceName} · ${d.projectName ?? d.appName}`}
                >
                  <Laptop className="size-3 shrink-0 text-muted-foreground" />
                  <span className="shrink-0 font-medium">{d.deviceName}</span>
                  <span className="text-muted-foreground">·</span>
                  {d.projectName ? (
                    <span className="flex min-w-0 items-center gap-1 truncate">
                      {d.projectColor !== null && (
                        <i
                          className="size-1.5 shrink-0 rounded-full"
                          style={{ background: `var(--c${d.projectColor})` }}
                        />
                      )}
                      <span className="truncate">{d.projectName}</span>
                    </span>
                  ) : (
                    <span className="min-w-0 truncate text-muted-foreground">{d.appName}</span>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* Bugünün en çok çalışılan 3 projesi (onaylı zaman bloklarından) */}
          {topProjects.length > 0 ? (
            <div className="mt-3 space-y-2">
              <div className="text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
                Kayıtlı zaman blokları
              </div>
              <ul className="space-y-2">
                {topProjects.map((p) => {
                  const tag = tags.get(p.id);
                  const color = tagColor(tag);
                  return (
                    <li key={p.id} className="space-y-1 text-xs">
                      <div className="flex items-center gap-1.5">
                        <i className="size-2 shrink-0 rounded-full" style={{ background: color }} />
                        <span className="min-w-0 flex-1 truncate font-medium">{tag?.name}</span>
                        <span className="shrink-0 text-[11px] text-muted-foreground tabular">
                          {formatDuration(p.seconds)}
                        </span>
                      </div>
                      <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full rounded-full"
                          style={{ width: `${Math.max(4, (p.seconds / maxProj) * 100)}%`, background: color }}
                        />
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : (
            <p className="mt-3 text-[11px] text-muted-foreground">Bugün kaydedilmiş zaman bloğu yok.</p>
          )}
        </div>

        {/* Alt hızlı eylemler */}
        <div className="mt-3 shrink-0 space-y-2 border-t border-border/60 pt-3">
          <div className="grid grid-cols-2 gap-2">
            <Button
              variant="outline"
              size="sm"
              className="h-8 justify-start px-2.5 text-xs"
              onClick={() => void api.openFromPopover("timesheet")}
            >
              <FileSpreadsheet className="size-3.5" />
              Çizelge
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-8 justify-start px-2.5 text-xs"
              onClick={() => void api.openFromPopover("review")}
            >
              <Inbox className="size-3.5" />
              Gözden geçir
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-8 justify-start px-2.5 text-xs"
              onClick={() => void api.openFromPopover("assign-recent")}
            >
              <ClockArrowDown className="size-3.5" />
              Son süreyi ata
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-8 justify-start px-2.5 text-xs"
              disabled={syncing}
              onClick={syncNow}
            >
              <RefreshCw className={syncing ? "size-3.5 animate-spin" : "size-3.5"} />
              {syncing ? "Eşitleniyor…" : "Eşitle"}
            </Button>
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" className="h-8 flex-1 text-xs" onClick={() => void api.openFromPopover(null)}>
              <ExternalLink className="size-3.5" />
              Uygulamayı Aç
            </Button>
            <Button
              variant={update?.ready ? "default" : "outline"}
              size="sm"
              className="h-8 shrink-0 px-2.5 text-xs"
              disabled={updateBusy}
              onClick={checkOrInstallUpdate}
              title={
                update?.ready
                  ? `Kum ${update.available} hazır — yükle ve yeniden başlat`
                  : updateDownloading
                    ? `Kum ${update?.available} indiriliyor…`
                    : "Uygulama güncellemesini denetle"
              }
            >
              {updateBusy || updateDownloading ? (
                <LoaderCircle className="size-3.5 animate-spin" />
              ) : (
                <Download className="size-3.5" />
              )}
              {installingUpdate
                ? "Kuruluyor…"
                : update?.ready
                  ? `v${update.available} Kur`
                  : updateDownloading
                    ? "İndiriliyor…"
                    : checkingUpdate || update?.checking
                      ? "Denetleniyor…"
                      : "Güncelle"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
