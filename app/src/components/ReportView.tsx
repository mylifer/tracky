import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Combine, X } from "lucide-react";
import {
  api,
  type CalendarMeeting,
  type CategoryLimit,
  type EntryView,
  type ProjectGoal,
  type Report,
  type Tag,
  type WorkBlock,
} from "../api";
import { addDays, addMonths, daysBetween, daysInMonth, isoDate, parseIsoDate, today } from "../lib/dates";
import { tagMap } from "../lib/tags";
import { useTauriEvent } from "../lib/useTauriEvent";
import { friendlyError, notifyChanged, toast, undoable, useChanged } from "../lib/feedback";
import { cn } from "../lib/utils";
import { useLatest } from "../lib/latest";
import { CAL_ZOOM_MIN, clampZoom, stepZoom, useZoomGestures } from "../lib/zoom";
import { AppList, Legend } from "./Breakdown";
import { type ColorLens, DayCalendar, HOUR_PX, WeekCalendar } from "./Calendar";
import { blockLabel } from "./calendar/Block";
import { sheetSpans } from "./calendar/TimesheetLines";
import {
  EditContext,
  type EntryDraft,
  ManualEntry,
  MeetingMenu,
  type MeetingSelection,
  RangeMenu,
  type RangeSelection,
} from "./SessionEdit";
import Summary from "./Summary";
import Toolbar from "./Toolbar";
import { Button } from "./ui/button";

// Açılışta çoğunlukla ekranda olmayan görünümler (uygulama çizelgesi, ay takvimi, çizelge
// görünümü) ilk açıldıklarında yüklenir; gün takvimi ve hafta takvimi hemen.
const AppTimeline = lazy(() => import("./AppTimeline"));
import MiniCalendar from "./MiniCalendar";
import { timesheetTotal } from "../lib/insights";
const MonthCalendar = lazy(() => import("./MonthCalendar"));
const DaySheet = lazy(() => import("./DaySheet"));
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";
import {
  type CalendarView,
  DeviceFilter,
  Empty,
  FIT_BOTTOM_PX,
  ProjectLegend,
  useCalendarFit,
  useCalendarView,
  useColorLens,
  useDraftMinutes,
  useHeight,
  ZoomControl,
} from "./report/parts";

export type Mode = "day" | "week" | "month";

/** Dönemin bütün zaman çizelgelerindeki satırları; projesi olan çizelge yoksa `null`. */
async function dayEntries(day: string, count = 1): Promise<EntryView[] | null> {
  const sheets = (await api.timesheetConfig()).timesheets.filter((t) => t.projects.length > 0);
  if (sheets.length === 0) return null;
  const days = await Promise.all(sheets.map((t) => api.timesheetDays(t.id, day, count)));
  return days.flat().flatMap((d) => d?.entries ?? []);
}

/** Süren dönemde raporun canlı yenilenme aralığı. */
const LIVE_REFRESH_MS = 15_000;

const MODES: { id: Mode; label: string; current: string; summary: string }[] = [
  { id: "day", label: "Gün", current: "Bugün", summary: "Gün" },
  { id: "week", label: "Hafta", current: "Bu hafta", summary: "Hafta" },
  { id: "month", label: "Ay", current: "Bu ay", summary: "Ay" },
];

type Props = {
  mode: Mode;
  start: string;
  title: string;
  onMode: (mode: Mode) => void;
  onPrev: () => void;
  onNext: () => void;
  onToday: (() => void) | null;
  onSelectDay: (iso: string) => void;
  /** Yan takvimden seçilen tarih: görünüm değişmeden o güne/haftaya gidilir. */
  onPickDate: (iso: string) => void;
  /** Projeye atanmamış süreyi gözden geçir. */
  onReview: () => void;
};

export default function ReportView(p: Props) {
  const days = p.mode === "day" ? 1 : p.mode === "week" ? 7 : daysInMonth(parseIsoDate(p.start));
  // Ay görünümünde zaman çizelgesi gerekmez (yalnızca gün toplamları).
  const timeline = p.mode !== "month";
  // Rapor hangi görünümün olduğuyla tutulur: hafta → ay geçişinde 7 günlük rapor ay takvimine
  // çizilmesin. Dönem değişirken (aynı görünüm) yenisi gelene kadar eskisi görünür kalır.
  const [loaded, setLoaded] = useState<{ mode: Props["mode"]; report: Report } | null>(null);
  const report = loaded?.mode === p.mode ? loaded.report : null;
  const [previousOf, setPreviousOf] = useState<{ key: string; report: Report } | null>(null);
  // Bilgisayar filtresi; `null`: tüm bilgisayarlar.
  const [device, setDevice] = useState<string | null>(null);
  // Gözden geçir'in önerdiği atanmamış süre (15 dakikadan kısa parçalar sayılmaz).
  const [reviewOf, setReviewOf] = useState<{ key: string; seconds: number; idle: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dailyHours, setDailyHours] = useState(8);
  const [limits, setLimits] = useState<CategoryLimit[]>([]);
  const [projectGoals, setProjectGoals] = useState<ProjectGoal[]>([]);
  const loadGoals = useCallback(() => {
    api.goals().then(
      (g) => {
        setDailyHours(g.dailyHours);
        setLimits(g.limits ?? []);
        setProjectGoals(g.projectGoals ?? []);
      },
      () => {},
    );
  }, []);
  useEffect(loadGoals, [loadGoals]);
  useChanged(loadGoals);

  // Gün ve hafta takviminde zaman çizelgesi satırları (gün sütunu ve çizelge merceği); `null`:
  // çizelge yok (sütun gizlenir). Hangi dönemin satırları olduğu da tutulur (toplantılardaki gibi).
  // Dönemde ve önceki dönemin aynı noktasına kadar zaman çizelgesine yazılan saat (saniye);
  // `null`: çizelge kurulmamış (özette takip edilen süre ana sayı kalır).
  const [sheetOf, setSheetOf] = useState<{ key: string; cur: number; prev: number | null } | null>(null);
  const [entriesOf, setEntriesOf] = useState<{ start: string; days: number; list: EntryView[] | null } | null>(null);

  // Her yükleme bir sıra numarası alır; geç gelen eski yanıt (başka dönem) ekranı ezmez.
  const begin = useLatest();
  const load = useCallback(() => {
    const current = begin();
    const mode = p.mode;
    api.report(p.start, days, timeline, undefined, device).then(
      (r) => {
        if (!current()) return;
        setLoaded({ mode, report: r });
        setError(null);
      },
      (e) => {
        if (!current()) return;
        // Önceki dönemin rakamları yeni başlığın altında kalmasın.
        setLoaded(null);
        setError(friendlyError(e));
      },
    );
    const start = parseIsoDate(p.start);
    const prevStart = p.mode === "month" ? addMonths(start, -1) : addDays(start, -days);
    const fullPrev = p.mode === "month" ? daysInMonth(prevStart) : days;
    // Süren dönem, önceki dönemin aynı duvar saati noktasına kadarki kısmıyla kıyaslanır
    // (bugün 10:00'da dünün 10:00'una kadarı; ayın 3'ünde geçen ayın ilk 3 günü; yaz saati güvenli).
    const now = new Date();
    const elapsed = +now - +start;
    const live = elapsed > 0 && elapsed < +addDays(start, days) - +start;
    let until: string | undefined;
    if (live) {
      const nowDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const dayOffset = Math.min(fullPrev - 1, Math.max(0, daysBetween(start, nowDay)));
      const prevCut = addDays(prevStart, dayOffset);
      prevCut.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());
      until = prevCut.toISOString();
    }
    const key = `${p.start}/${days}`;
    const prevKey = `${key}/${device ?? ""}`;
    api.report(isoDate(prevStart), fullPrev, false, until, device).then(
      (r) => current() && setPreviousOf({ key: prevKey, report: r }),
      () => current() && setPreviousOf(null),
    );
    Promise.all([
      timesheetTotal(start, days),
      timesheetTotal(prevStart, fullPrev, until ? new Date(until) : undefined).catch(() => null),
    ]).then(
      ([cur, prev]) => current() && setSheetOf(cur === null ? null : { key, cur, prev }),
      () => current() && setSheetOf(null),
    );
    api.unassigned(p.start, days).then(
      (u) => current() && setReviewOf({ key, seconds: u.totalSeconds, idle: u.idleSeconds }),
      () => current() && setReviewOf(null),
    );
    const day = p.start;
    dayEntries(day, days).then(
      (list) => current() && setEntriesOf({ start: day, days, list }),
      () => current() && setEntriesOf(null),
    );
  }, [p.start, p.mode, days, timeline, device]);

  useEffect(load, [load]);
  // Seçili bilgisayarın bu aralıkta süresi yoksa (ya da tek bilgisayar kaldıysa) filtre kalkar.
  useEffect(() => {
    if (report && device && !report.devices.some((d) => d.id === device)) setDevice(null);
  }, [report, device]);
  useTauriEvent(api.onSync, load);
  useChanged(load);

  // Gün takviminde toplantılar (haftada gösterilmez, blok kenarları sınırlarına yapışır);
  // `null`: takvim bağlı değil (sütun gizlenir). Hangi aralığın toplantıları olduğu da tutulur:
  // gün değişince yenisi gelene kadar önceki günün toplantıları yeni güne çizilmesin.
  const [meetingsOf, setMeetingsOf] = useState<{ start: string; days: number; list: CalendarMeeting[] } | null>(null);
  const [calendarOn, setCalendarOn] = useState(false);
  const [calendarRev, setCalendarRev] = useState(0);
  useEffect(() => {
    api.calendarStatus().then(
      (s) => setCalendarOn(!!s.url),
      () => {},
    );
  }, []);
  useTauriEvent(api.onCalendar, (s) => {
    setCalendarOn(!!s.url);
    setCalendarRev((r) => r + 1);
  });
  useChanged(() => {
    if (calendarOn) setCalendarRev((r) => r + 1);
  });
  useEffect(() => {
    if (!calendarOn || (p.mode !== "day" && p.mode !== "week")) return setMeetingsOf(null);
    let live = true;
    const start = p.start;
    api.meetings(start, days).then(
      (list) => live && setMeetingsOf({ start, days, list }),
      () => live && setMeetingsOf(null),
    );
    return () => {
      live = false;
    };
  }, [calendarOn, calendarRev, p.mode, p.start, days]);
  // `null`: takvim bağlı değil (sütun gizlenir); başka günün listesi gelene kadar boş sütun.
  const meetings = meetingsOf && (meetingsOf.start === p.start && meetingsOf.days === days ? meetingsOf.list : []);
  const entries = entriesOf && (entriesOf.start === p.start && entriesOf.days === days ? entriesOf.list : []);
  const sheet = useMemo(() => sheetSpans(entries ?? []), [entries]);

  const from = parseIsoDate(p.start);
  const end = addDays(from, days);
  const isLive = new Date() < end && new Date() >= from;
  // Süren dönemde takip durumu her pencere geçişinde gelir; raporu her seferinde
  // yeniden hesaplamak yerine en çok 15 sn'de bir yenile. Pencere kapalıyken (uygulama
  // menü çubuğunda sürerken) ya da simge durumundayken hiç yenileme: rapor hesabı depoyu
  // kilitler, görünmeyen ekran için takibi bekletmeye değmez.
  const pending = useRef<number | null>(null);
  useTauriEvent(api.onStatus, () => {
    if (!isLive || pending.current !== null || document.visibilityState === "hidden") return;
    pending.current = window.setTimeout(() => {
      pending.current = null;
      load();
    }, LIVE_REFRESH_MS);
  });
  useEffect(
    () => () => {
      if (pending.current !== null) window.clearTimeout(pending.current);
      pending.current = null;
    },
    [load],
  );
  // Gizliyken atlanan yenilemeyi, pencere yeniden görününce hemen yap.
  useEffect(() => {
    if (!isLive) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [isLive, load]);

  const tags = useMemo(() => tagMap(report?.tags ?? []), [report]);
  const categories = useMemo(() => (report?.tags ?? []).filter((t) => t.kind === "category"), [report]);
  const projects = useMemo(() => (report?.tags ?? []).filter((t) => t.kind === "project"), [report]);
  const order = useMemo(() => {
    const present = new Set((report?.categories ?? []).map((c) => c.id));
    const ids: (string | null)[] = categories.map((c) => c.id).filter((id) => present.has(id));
    if (present.has(null)) ids.push(null);
    return ids;
  }, [report, categories]);

  const mode = MODES.find((m) => m.id === p.mode) ?? MODES[0];
  const [draft, setDraft] = useState<EntryDraft | null>(null);
  const [calendarView, setCalendarView] = useCalendarView();
  const [lens, setLens] = useColorLens();
  const [draftMinutes, setDraftMinutes] = useDraftMinutes();
  const [preview, setPreview] = useState<[number, number] | null>(null);
  const [selection, setSelection] = useState<RangeSelection | null>(null);
  const [meetingSel, setMeetingSel] = useState<MeetingSelection | null>(null);
  const closeSelection = useCallback(() => {
    setSelection(null);
    setMeetingSel(null);
  }, []);
  // Seçim menüsü eski günün zamanlarını taşır; gün değişince kapanır.
  useEffect(closeSelection, [p.start, p.mode, closeSelection]);
  const selectRange = useCallback(
    (start: number, end: number, x: number, y: number, scope?: RangeSelection["scope"]) =>
      setSelection({ start, end, x, y, scope }),
    [],
  );
  const openDraft = useCallback((start: number, end: number, label?: string, project?: string | null) => {
    const hm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    // Form dakika hassasiyetinde: başlangıç yukarı, bitiş aşağı yuvarlanır ki komşu oturumlarla çakışmasın.
    const a = new Date(Math.ceil(start / 60_000) * 60_000);
    const b = new Date(Math.floor(end / 60_000) * 60_000);
    // Gece yarısını aşan boşluk günün sonunda kesilir (saat alanı 24:00 alamaz).
    const to = isoDate(b) === isoDate(a) ? hm(b) : "23:59";
    setDraft((d) => ({ date: isoDate(a), from: hm(a), to, seq: (d?.seq ?? 0) + 1, label, project }));
    setPreview([start, end]);
  }, []);
  // Shift+tıkla seçilen takvim blokları (başlangıçlarıyla); Shift+A birleştirir, Esc bırakır.
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [merging, setMerging] = useState(false);
  useEffect(() => setPicked(new Set()), [p.start, p.mode]);
  const onPick = useCallback(
    (b: WorkBlock) =>
      setPicked((s) => {
        const next = new Set(s);
        if (!next.delete(b.start)) next.add(b.start);
        return next;
      }),
    [],
  );
  const editCtx = useMemo(
    () => ({ categories, projects, onChanged: notifyChanged, picked, onPick }),
    [categories, projects, picked, onPick],
  );
  const pickedBlocks = (report?.work.blocks ?? []).filter((b) => picked.has(b.start));
  /**
   * Seçilen blokları tek blok yapar: en uzun bloğu ilk başlangıçtan son bitişe uzatır. Aradaki
   * süre onun kategorisini ve projesini alır, kaydı olmayan boşluklar elle kayıtla dolar; zaman
   * çizelgesinde tek satır olur.
   */
  async function mergePicked() {
    if (merging) return;
    if (pickedBlocks.length < 2) {
      toast("Birleştirmek için Shift+tıkla en az iki blok seç");
      return;
    }
    if (new Set(pickedBlocks.map((b) => isoDate(new Date(b.start)))).size > 1) {
      toast("Yalnızca aynı günün blokları birleştirilebilir", { tone: "error" });
      return;
    }
    const main = pickedBlocks.reduce((a, b) => (b.activeSeconds > a.activeSeconds ? b : a));
    const start = Math.min(...pickedBlocks.map((b) => +new Date(b.start)));
    const end = Math.max(...pickedBlocks.map((b) => +new Date(b.end)));
    const iso = (t: number) => new Date(t).toISOString();
    setMerging(true);
    try {
      await undoable(
        api.resizeBlock(
          main.start,
          main.end,
          iso(start),
          iso(end),
          blockLabel(main, tags),
          main.categoryId,
          main.projectId,
        ),
        `${pickedBlocks.length} blok birleşti`,
      );
      setPicked(new Set());
      notifyChanged();
    } catch (e) {
      toast(friendlyError(e), { tone: "error" });
    } finally {
      setMerging(false);
    }
  }
  // İşleyici her çizimde güncellenir; dinleyici bir kez eklenir.
  const pickKeys = useRef<((e: KeyboardEvent) => void) | null>(null);
  pickKeys.current = (e) => {
    if (picked.size === 0 || e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey) return;
    const el = e.target as HTMLElement | null;
    if (el?.closest("input, textarea, select, [contenteditable], [role=dialog], [role=listbox], [role=menu]")) return;
    if (e.key === "Escape") setPicked(new Set());
    else if (e.shiftKey && (e.code === "KeyA" || e.key.toLowerCase() === "a")) void mergePicked();
    else return;
    e.preventDefault();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => pickKeys.current?.(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // Hafta görünümünde elle kayıt varsayılan olarak bugüne (haftadaysa) ya da haftanın ilk gününe.
  const todayIso = isoDate(today());
  const manualDay =
    todayIso >= p.start && todayIso < isoDate(addDays(parseIsoDate(p.start), days)) ? todayIso : p.start;

  // Yakınlaştırma: takvimde saat yüksekliği, uygulama çizelgesinde gösterilen saat aralığı.
  const appsView = p.mode !== "month" && calendarView === "apps" && !!report && report.totalSeconds > 0;
  // Çizelge görünümü: günün blokları ve zaman çizelgesi satırları (DaySheet). Çizelgesi olmayan
  // kullanıcıda takvime düşer; satırlar yüklenene kadar var sayılır (görünüm sıçramasın).
  const hasSheet = entriesOf === null || entriesOf.list !== null;
  const sheetView = p.mode === "day" && calendarView === "sheet" && hasSheet;
  // Seçicide görünen değer: hafta görünümünde çizelge, ayda ikisi de yok; takvim seçili görünür.
  const shownView: CalendarView =
    p.mode === "month" || (calendarView === "sheet" && !sheetView) ? "calendar" : calendarView;
  // Proje ve çizelge merceği yalnızca gün/hafta takviminde; ay ve uygulama çizelgesi kategori
  // renginde kalır. Çizelgesi olmayan kullanıcıda çizelge merceği kategoriye düşer.
  const calLens: ColorLens =
    p.mode === "month" || appsView || (lens === "sheet" && entries === null) ? "category" : lens;
  const zoomable = p.mode !== "month" && !sheetView && !!report && (report.totalSeconds > 0 || report.idle.length > 0);
  const [calZoom, setCalZoom] = useState(1);
  const [appZoom, setAppZoom] = useState(1);
  // "Sığdır": takvimin bütün saatleri pencereye sığar; açıkken gün değişince ve pencere boyu değişince
  // ölçek yeniden hesaplanır, elle yakınlaştırınca kapanır.
  const [calFit, setCalFit] = useCalendarFit();
  const scroller = useRef<HTMLDivElement>(null);
  const [calendarArea, setCalendarArea] = useState<HTMLDivElement | null>(null);
  // Takvim yakınlaşırken imlecin altındaki saat yerinde kalsın: imlecin saat ızgarasındaki
  // konumu (son çizimdeki ölçekle) saklanır, çizimden sonra kaydırma buna göre düzeltilir.
  const rendered = useRef(1);
  const anchor = useRef<number | null>(null);
  function zoomCalendar(next: (z: number) => number, clientY?: number) {
    const grid = calendarArea?.querySelector("[data-zoom-grid]");
    const box = scroller.current?.getBoundingClientRect();
    if (grid && box && anchor.current === null) {
      const y = clientY ?? box.top + box.height / 2;
      anchor.current = Math.max(0, y - grid.getBoundingClientRect().top);
    }
    setCalFit(false);
    setCalZoom((z) => clampZoom(next(z), CAL_ZOOM_MIN));
  }
  const fitCalendar = useCallback(() => {
    const grid = calendarArea?.querySelector<HTMLElement>("[data-zoom-grid]");
    const box = scroller.current;
    const hours = Number(grid?.dataset.hours);
    if (!grid || !box || !hours) return;
    // Izgaranın kaydırılan içerikteki yeri: üstündeki kart ve sütun başlıkları da ekranda kalsın.
    const offset = grid.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    const z = clampZoom((box.clientHeight - offset - FIT_BOTTOM_PX) / (hours * HOUR_PX), CAL_ZOOM_MIN);
    setCalZoom((cur) => (Math.abs(cur - z) < 0.005 ? cur : z));
  }, [calendarArea]);
  useLayoutEffect(() => {
    if (anchor.current !== null && scroller.current) {
      scroller.current.scrollTop += anchor.current * (calZoom / rendered.current - 1);
    }
    anchor.current = null;
    rendered.current = calZoom;
  }, [calZoom]);
  useZoomGestures(calendarArea, (factor, _x, y) => {
    // Ay görünümünde yakınlaştırma yok: gizlice değişip gün görünümüne taşınmasın.
    if (zoomable && !appsView) zoomCalendar((z) => z * factor, y);
  });
  const zoom = appsView ? appZoom : calZoom;
  // Yapışkan araç satırının ve kart başlığının yüksekliği: kart başlığı araç satırının, takvim
  // sütun başlıkları ikisinin altına yapışır.
  const [bar, setBar] = useState<HTMLDivElement | null>(null);
  const barHeight = useHeight(bar);
  const [head, setHead] = useState<HTMLDivElement | null>(null);
  const headHeight = useHeight(head);
  const fitting = calFit && zoomable && !appsView;
  useLayoutEffect(() => {
    if (fitting) fitCalendar();
  }, [fitting, fitCalendar, report, meetings, entries, p.mode, headHeight, barHeight]);
  useEffect(() => {
    const box = scroller.current;
    if (!fitting || !box) return;
    const ro = new ResizeObserver(() => fitCalendar());
    ro.observe(box);
    return () => ro.disconnect();
  }, [fitting, fitCalendar]);
  const setZoom = (next: (z: number) => number) =>
    appsView ? setAppZoom((z) => clampZoom(next(z))) : zoomCalendar(next);
  const fitZoom = () => {
    if (appsView) return setAppZoom(1);
    setCalFit(true);
    fitCalendar();
    if (scroller.current) scroller.current.scrollTop = 0;
  };

  // Bugünü gösteren gün/hafta açılınca şimdiki saat ekranın ortasına gelir (yapışkan başlıkların
  // altında kalan alanın ortası). Dönem başına bir kez: sonraki yenilemeler kaydırmayı bozmasın.
  // Pencere kapatılınca gizlenip görünüm açık kaldığından pencere yeniden açılınca (ya da uzun bir
  // aradan sonra öne gelince) yeniden ortalanır.
  const centered = useRef<string | null>(null);
  const [shown, setShown] = useState(0);
  useEffect(() => {
    let away = Date.now();
    const again = () => setShown((n) => n + 1);
    const onVisible = () => {
      if (document.visibilityState === "visible") again();
    };
    const onBlur = () => {
      away = Date.now();
    };
    const onFocus = () => {
      if (Date.now() - away > 5 * 60_000) again();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, []);
  useEffect(() => {
    const key = `${p.mode}:${p.start}:${sheetView}:${shown}`;
    if (centered.current === key) return;
    const box = scroller.current;
    // Görünüm değişirken ilk çizimde `calendarArea` hâlâ sayfadan kalkmış eski takvimi gösterir;
    // çizgi sayfadaki kaydırma kutusunda aranır.
    const line = report ? box?.querySelector("[data-now-line]") : null;
    const grid = report ? box?.querySelector<HTMLElement>("[data-initial-hour]") : null;
    // Gizli pencerede ölçü yok; görünür olunca yeniden denenir.
    if (!box || box.clientHeight === 0 || (!line && !grid)) return;
    centered.current = key;
    const top = barHeight + headHeight;
    if (line) {
      const y = line.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
      box.scrollTop = Math.max(0, y - (top + box.clientHeight) / 2);
    } else if (grid) {
      const initialHour = Number(grid.dataset.initialHour);
      if (initialHour > 0) {
        const gridTop = grid.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
        box.scrollTop = Math.max(0, gridTop + initialHour * HOUR_PX * calZoom - top - 40);
      }
    }
  });

  // Klavye: +/− yakınlaştır, 0 sıfırla (⌘ ile ya da tek başına).
  const zoomKeys = useRef(setZoom);
  zoomKeys.current = setZoom;
  const fitKey = useRef(fitZoom);
  fitKey.current = fitZoom;
  useEffect(() => {
    if (!zoomable) return;
    function onKey(e: KeyboardEvent) {
      if (e.altKey || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable], [role=dialog], [role=listbox], [role=menu]"))
        return;
      const dir = e.key === "+" || e.key === "=" ? 1 : e.key === "-" ? -1 : e.key === "0" ? 0 : null;
      if (dir === null) return;
      e.preventDefault();
      if (dir === 0) fitKey.current();
      else zoomKeys.current((z) => stepZoom(z, dir, CAL_ZOOM_MIN));
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoomable]);

  // Üst çubuk ve araç satırı her görünümde aynıdır: o görünümde anlamı olmayan düğme gizlenmez,
  // soluk kalır (düğmelerin yeri kaymasın).
  const lensOff =
    p.mode === "month"
      ? "Ay görünümünde bloklar kategori renginde"
      : sheetView
        ? "Çizelgede bloklar proje renginde"
        : appsView
          ? "Uygulamalar kategori renginde gösterilir"
          : null;
  const zoomOff = zoomable
    ? null
    : p.mode === "month"
      ? "Ay görünümünde yakınlaştırma yok"
      : sheetView
        ? "Çizelgede yakınlaştırma yok"
        : "Bu aralıkta kayıt yok";

  const dayStatus = useMemo(() => {
    const map = new Map<string, { stale: number; pending: number }>();
    for (const e of entries ?? []) {
      const cur = map.get(e.date) ?? { stale: 0, pending: 0 };
      if (e.stale !== null) cur.stale += 1;
      else if (!e.exported) cur.pending += 1;
      if (cur.stale > 0 || cur.pending > 0) map.set(e.date, cur);
    }
    return map;
  }, [entries]);

  return (
    <>
      <Toolbar title={p.title}>
        <Tabs value={shownView} onValueChange={(v) => setCalendarView(v as CalendarView)}>
          <TabsList className="h-7" aria-label="Takvim görünümü">
            <TabsTrigger value="calendar" className="px-2.5 text-xs">
              Takvim
            </TabsTrigger>
            <TabsTrigger
              value="apps"
              className="px-2.5 text-xs"
              disabled={p.mode === "month"}
              title={p.mode === "month" ? "Ay görünümünde uygulama çizelgesi yok" : undefined}
            >
              Uygulamalar
            </TabsTrigger>
            {hasSheet && (
              <TabsTrigger
                value="sheet"
                className="px-2.5 text-xs"
                disabled={p.mode !== "day"}
                title={
                  p.mode === "day" ? "Günün blokları ve zaman çizelgesi satırları" : "Çizelge yalnızca gün görünümünde"
                }
              >
                Çizelge
              </TabsTrigger>
            )}
          </TabsList>
        </Tabs>
        <Tabs value={p.mode} onValueChange={(v) => p.onMode(v as Mode)}>
          <TabsList className="h-7" aria-label="Görünüm">
            {MODES.map((m, i) => (
              <TabsTrigger key={m.id} value={m.id} className="px-2.5 text-xs" title={`${m.label} (${i + 1})`}>
                {m.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="icon-sm" onClick={p.onPrev} aria-label="Önceki" title="Önceki (←)">
            <ChevronLeft />
          </Button>
          <Button
            variant="outline"
            size="sm"
            // "Bugün" / "Bu hafta" / "Bu ay" aynı genişlikte: görünüm değişince düğmeler kaymasın.
            className="min-w-19"
            onClick={p.onToday ?? undefined}
            disabled={!p.onToday}
            title="Bugüne dön (T)"
          >
            {mode.current}
          </Button>
          <Button variant="ghost" size="icon-sm" onClick={p.onNext} aria-label="Sonraki" title="Sonraki (→)">
            <ChevronRight />
          </Button>
        </div>
      </Toolbar>

      {/* Kaydırma çubuğunun yeri hep ayrılır (izi saydam): kısa içerikte (Çizelge) araç satırı sağa
          kaymasın. `scrollbar-gutter` WebKit'te işlemediği için `overflow-y: scroll`. */}
      <div
        ref={scroller}
        className="@container flex-1 overflow-y-scroll px-5 pb-6"
        style={{ ["--bar-h" as string]: `${barHeight}px` }}
      >
        {/* Araç satırı: solda bilgisayar filtresi, sağda hep aynı sırada renk, yakınlaştırma, kayıt. */}
        <div
          ref={setBar}
          className="sticky top-0 z-40 -mx-5 flex flex-wrap items-start gap-x-3 gap-y-2 bg-background px-5 pb-3"
        >
          {report && report.devices.length > 1 && (
            <DeviceFilter devices={report.devices} value={device} onChange={setDevice} />
          )}
          <div className="ml-auto flex items-center gap-3">
            <div className="flex items-center gap-1.5" title={lensOff ?? undefined}>
              <span className={cn("text-[11px] text-muted-foreground", lensOff && "opacity-50")} aria-hidden>
                Renk
              </span>
              <Tabs
                value={lens === "sheet" && !hasSheet ? "category" : lens}
                onValueChange={(v) => setLens(v as ColorLens)}
              >
                <TabsList className="h-7" aria-label="Blokların rengi">
                  <TabsTrigger value="category" className="px-2.5 text-xs" disabled={!!lensOff}>
                    Kategori
                  </TabsTrigger>
                  <TabsTrigger value="project" className="px-2.5 text-xs" disabled={!!lensOff}>
                    Proje
                  </TabsTrigger>
                  {hasSheet && (
                    <TabsTrigger
                      value="sheet"
                      className="px-2.5 text-xs"
                      disabled={!!lensOff}
                      title={lensOff ? undefined : "Başlık zaman çizelgesinde o aralıkta yazan, renk satırın projesi"}
                    >
                      Açıklama
                    </TabsTrigger>
                  )}
                </TabsList>
              </Tabs>
            </div>
            <ZoomControl
              zoom={zoom}
              min={appsView ? 1 : CAL_ZOOM_MIN}
              fit={fitting}
              onZoom={setZoom}
              onFit={fitZoom}
              off={zoomOff}
            />
            <span title={p.mode === "month" ? "Ay görünümünde bir güne tıkla" : undefined}>
              <ManualEntry
                day={p.mode === "day" ? p.start : manualDay}
                categories={categories}
                projects={projects}
                onChanged={notifyChanged}
                draft={draft}
                onClose={() => setPreview(null)}
                disabled={p.mode === "month"}
              />
            </span>
          </div>
        </div>
        {error && <p className="pb-3 text-xs text-destructive selectable">{error}</p>}
        {!report && !error && (
          <div className="grid gap-4 @[880px]:grid-cols-[minmax(0,1fr)_292px]" aria-busy>
            <div className="skeleton h-[420px] rounded-xl" />
            <div className="skeleton hidden h-[420px] rounded-xl @[880px]:block" />
          </div>
        )}
        {report && sheetView && (
          <Suspense fallback={<div className="skeleton h-[420px] rounded-xl" />}>
            <DaySheet day={p.start} report={report} tags={tags} projects={projects} onChanged={notifyChanged} />
          </Suspense>
        )}
        {report && !sheetView && (
          <div className="grid gap-4 @[880px]:grid-cols-[minmax(0,1fr)_292px]">
            <div className="min-w-0 space-y-4">
              <Card className="gap-3 py-3" style={{ ["--cal-head" as string]: `${barHeight + headHeight}px` }}>
                {(order.length > 0 || calLens !== "category") && (
                  // Yakınlaşınca uzun takvimde lejant araç satırının altında görünür kalsın.
                  <CardContent ref={setHead} className="sticky top-(--bar-h) z-30 -mt-3 rounded-t-xl bg-card pt-3 pb-1">
                    {calLens !== "category" ? (
                      <ProjectLegend buckets={report.projects} tags={tags} />
                    ) : (
                      <Legend order={order} tags={tags} />
                    )}
                  </CardContent>
                )}
                <CardContent className="px-3">
                  {p.mode !== "month" && report.totalSeconds === 0 && report.idle.length === 0 && (
                    <Empty future={+from > Date.now()} />
                  )}
                  <div ref={setCalendarArea}>
                    <EditContext.Provider value={editCtx}>
                      <Suspense fallback={<div className="skeleton h-[420px] rounded-xl" />}>
                        {p.mode === "month" ? (
                          <MonthCalendar
                            from={from}
                            days={report.days}
                            tags={tags}
                            dailyHours={dailyHours}
                            dayStatus={dayStatus}
                            onSelectDay={p.onSelectDay}
                          />
                        ) : appsView ? (
                          <AppTimeline
                            from={from}
                            days={days}
                            windows={report.windows}
                            tags={tags}
                            onSelectDay={p.onSelectDay}
                            zoom={appZoom}
                            onZoom={(z) => setAppZoom(clampZoom(z))}
                            onSelectSpan={selectRange}
                          />
                        ) : p.mode === "day" ? (
                          <DayCalendar
                            from={from}
                            blocks={report.work.blocks}
                            idle={report.idle}
                            segments={report.timeline}
                            windows={report.windows}
                            tags={tags}
                            meetings={meetings}
                            // Çizelge görünümünde satırlar yanda; takvimde ayrıca sütun olmaz.
                            entries={entries}
                            onMeeting={(meeting, x, y) => setMeetingSel({ meeting, x, y })}
                            onEmpty={openDraft}
                            onRange={selectRange}
                            preview={preview}
                            hourPx={HOUR_PX * calZoom}
                            lens={calLens}
                            sheet={sheet}
                            draft={draftMinutes}
                            onDraft={setDraftMinutes}
                          />
                        ) : (
                          <WeekCalendar
                            from={from}
                            blocks={report.work.blocks}
                            idle={report.idle}
                            dayTotals={report.days.map((d) => d.seconds)}
                            windows={report.windows}
                            tags={tags}
                            onSelectDay={p.onSelectDay}
                            onEmpty={openDraft}
                            onRange={selectRange}
                            preview={preview}
                            hourPx={HOUR_PX * calZoom}
                            lens={calLens}
                            sheet={sheet}
                            entries={entries}
                            dayStatus={dayStatus}
                            meetings={meetings}
                          />
                        )}
                      </Suspense>
                    </EditContext.Provider>
                    {pickedBlocks.length > 0 && (
                      <div className="sticky bottom-3 z-30 mt-2 flex justify-center">
                        <div
                          role="toolbar"
                          aria-label="Seçili bloklar"
                          className="flex items-center gap-2 rounded-xl border bg-popover px-3 py-1.5 text-xs shadow-lg"
                        >
                          <span className="tabular">
                            <b className="font-semibold">{pickedBlocks.length}</b> blok seçildi
                          </span>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={pickedBlocks.length < 2 || merging}
                            title="En uzun bloğun kategorisi ve projesiyle tek blok olur (Shift+A)"
                            onClick={() => void mergePicked()}
                          >
                            <Combine /> Birleştir
                          </Button>
                          <button
                            aria-label="Seçimi kaldır"
                            title="Seçimi kaldır (Esc)"
                            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                            onClick={() => setPicked(new Set())}
                          >
                            <X className="size-3.5" />
                          </button>
                        </div>
                      </div>
                    )}
                    {selection && (
                      <RangeMenu
                        selection={selection}
                        categories={categories}
                        projects={projects}
                        onAddEntry={openDraft}
                        onChanged={notifyChanged}
                        onClose={closeSelection}
                      />
                    )}
                    {meetingSel && (
                      <MeetingMenu
                        selection={meetingSel}
                        projects={projects}
                        onAddEntry={openDraft}
                        onChanged={notifyChanged}
                        onClose={closeSelection}
                      />
                    )}
                  </div>
                </CardContent>
              </Card>
              {report.apps.length > 0 && (
                <Card className="gap-2">
                  <CardHeader>
                    <CardTitle>Uygulamalar ve pencereler</CardTitle>
                  </CardHeader>
                  <CardContent className="px-2">
                    <AppList
                      apps={report.apps}
                      tags={tags}
                      categories={categories as Tag[]}
                      start={p.start}
                      days={days}
                      onChanged={notifyChanged}
                    />
                  </CardContent>
                </Card>
              )}
            </div>
            <div className="min-w-0 space-y-4">
              {p.mode !== "month" && (
                // Outlook'taki gibi: tarihler arasında hızlı gezinti.
                <MiniCalendar className="hidden @[880px]:block" start={p.start} days={days} onSelect={p.onPickDate} />
              )}
              <Summary
                report={report}
                previous={previousOf?.key === `${p.start}/${days}/${device ?? ""}` ? previousOf.report : null}
                sheet={!device && sheetOf?.key === `${p.start}/${days}` ? sheetOf : null}
                tags={tags}
                days={days}
                dailyHours={dailyHours}
                limits={p.mode === "day" ? limits : []}
                projectGoals={p.mode === "week" ? projectGoals : []}
                unassigned={reviewOf?.key === `${p.start}/${days}` ? reviewOf : null}
                mode={p.mode}
                title={isLive ? mode.current : mode.summary}
                onReview={p.onReview}
              />
            </div>
          </div>
        )}
      </div>
    </>
  );
}
