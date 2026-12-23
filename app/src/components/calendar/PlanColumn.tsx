import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, Combine, Scissors, Trash2 } from "lucide-react";
import type { CalendarMeeting, PlanBlock, Tag, WindowSpan } from "../../api";
import { api, formatDuration, NO_PROJECT } from "../../api";
import { addDays, formatTime, fromWallMs, isoDate, wallMs } from "../../lib/dates";
import { CHANGED, friendlyError, toast, undoable, UNDONE, useChanged } from "../../lib/feedback";
import { useLatest } from "../../lib/latest";
import { buildModel, relabel } from "../../lib/learn";
import { routeWindowByMicroProjects } from "../../lib/microProjects";
import {
  PLAN_DEFAULTS,
  type Slot,
  confirm,
  draftSlots,
  draw,
  fromApi,
  meetingSlots,
  mergeWith,
  move,
  placeOverlapLanes,
  remove,
  resize,
  snap,
  split,
  subtract,
  toApi,
  update,
  visibleSuggestions,
  withAssigned,
  PLAN_ASSIGNED,
  PLAN_CHANGED,
  PLAN_MEETING_ATTENDED,
  type PlanAssigned,
} from "../../lib/plan";
import { quickProjects, rememberRecent } from "../../lib/projectOptions";
import { UNASSIGNED, tagColor } from "../../lib/tags";
import { cn } from "../../lib/utils";
import { useFocusTrap } from "../../lib/useFocusTrap";
import { blockWindows } from "../../lib/blockWindows";
import { AppIcon } from "../AppIcon";
import { ProjectSelect } from "../ProjectSelect";
import { useEdit } from "../SessionEdit";
import { Button } from "../ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Column, DRAG_MIN_PX, FULL_LABEL_PX, HATCH, HOUR_MS, LABEL_MIN_PX, type Range } from "./grid";
import { ResizePill } from "./ResizePill";
import { topWindow } from "./windowLanes";

const iso = (t: number) => new Date(t).toISOString();
const time = (t: number) => formatTime(new Date(t));
/** Öneri modelinin baktığı geçmiş (gün). */
const HISTORY_DAYS = 60;

/** Önerilerden verilen aralıkları çıkarır (5 dakikadan kısa kalan parçalar düşer). */
function cutOut(list: Slot[], spans: { start: number; end: number }[]): Slot[] {
  return list.flatMap((d) =>
    subtract(d.start, d.end, spans)
      .filter(([x, y]) => y - x >= 5 * 60_000)
      .map(([x, y]) => ({ ...d, start: x, end: y })),
  );
}

/** Geri alınan plan kayıtlarında localStorage'daki öneri/gizlenen toplantı durumunu geri yükler. */
const PLAN_UNDO_SIDECAR = new Map<number, { day: string; stored: Slot[]; dismissed: string[] }>();
const PLAN_SIDECAR_RESTORED = "kum:plan-sidecar-restored";

function writeStored<T>(key: string, value: T) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* depolama kapalıysa yalnızca bu oturumda */
  }
}

if (typeof window !== "undefined") {
  window.addEventListener(UNDONE, (e: Event) => {
    const id = (e as CustomEvent<number>).detail;
    const snap = PLAN_UNDO_SIDECAR.get(id);
    if (!snap) return;
    PLAN_UNDO_SIDECAR.delete(id);
    writeStored(`kum.plan.suggestions.${snap.day}`, snap.stored);
    writeStored(`kum.plan.dismissedMeetings.${snap.day}`, snap.dismissed);
    window.dispatchEvent(new CustomEvent(PLAN_SIDECAR_RESTORED, { detail: snap }));
  });
}

/** Bu cihazda saklanan liste (günün önerileri, silinen etkinlik önerileri); gün değişimine dayanıklı. */
function useStored<T>(key: string, empty: T): [T, (v: T | ((prev: T) => T), forKey?: string) => void] {
  const keyRef = useRef(key);
  keyRef.current = key;
  const read = useCallback((): T => {
    try {
      const v = localStorage.getItem(key);
      return v ? (JSON.parse(v) as T) : empty;
    } catch {
      return empty;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const [value, setValue] = useState<T>(read);
  useEffect(() => setValue(read()), [read]);
  const set = useCallback(
    (v: T | ((prev: T) => T), forKey?: string) => {
      const targetKey = forKey ?? keyRef.current;
      if (targetKey !== keyRef.current) {
        // Kullanıcı başka güne geçtiyse yalnızca özgün günün localStorage'ını güncelle.
        let prev = empty;
        try {
          const raw = localStorage.getItem(targetKey);
          if (raw) prev = JSON.parse(raw) as T;
        } catch {
          /* yoksay */
        }
        const next = typeof v === "function" ? (v as (prev: T) => T)(prev) : v;
        writeStored(targetKey, next);
        return;
      }
      setValue((prev) => {
        const next = typeof v === "function" ? (v as (prev: T) => T)(prev) : v;
        writeStored(targetKey, next);
        return next;
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  return [value, set];
}

/**
 * Günün planı (docs/gun-plani.md): onaylı bloklar sunucudan; öneriler takvim etkinliklerinden
 * (her zaman) ve "Öner" ile bilgisayar kaydından (bu cihazda saklanır, kendiliğinden yenilenmez).
 * `enabled` değilse hiçbir şey yüklenmez (eski görünüm).
 */
export function usePlan(from: Date, windows: WindowSpan[], meetings: CalendarMeeting[] | null, enabled: boolean) {
  const edit = useEdit();
  const latest = useLatest();
  const dayStart = +from;
  const dayEnd = +addDays(from, 1);
  const day = isoDate(from);
  const dayRef = useRef(day);
  dayRef.current = day;
  const [confirmed, setConfirmed] = useState<Slot[] | null>(null);
  const storedKey = `kum.plan.suggestions.${day}`;
  const dismissedKey = `kum.plan.dismissedMeetings.${day}`;
  const [stored, setStored] = useStored<Slot[]>(storedKey, []);
  const [dismissed, setDismissed] = useStored<string[]>(dismissedKey, []);
  const confirmedRef = useRef(confirmed);
  confirmedRef.current = confirmed;
  const meetingsRef = useRef(meetings);
  meetingsRef.current = meetings;
  const storedRef = useRef(stored);
  storedRef.current = stored;
  const dismissedRef = useRef(dismissed);
  dismissedRef.current = dismissed;
  const [suggesting, setSuggesting] = useState(false);
  const [prevStored, setPrevStored] = useState<{ stored: Slot[]; dismissed: string[] } | null>(null);
  useEffect(() => {
    setPrevStored(null);
  }, [day]);
  const load = useCallback(() => {
    if (!enabled) return;
    const current = latest();
    api.getPlan(iso(dayStart), iso(dayEnd)).then(
      (list) => {
        if (!current()) return;
        setConfirmed(list.map(fromApi));
      },
      (e) => {
        if (!current()) return;
        toast(friendlyError(e), { tone: "error" });
      },
    );
  }, [dayStart, dayEnd, enabled, latest]);
  useEffect(() => {
    setConfirmed(null);
    load();
  }, [load]);
  // Geri alma ve başka sayfalardaki değişiklikler.
  useChanged(load);

  // Plan onayı geri alınınca gizlenen toplantı ve bilgisayar önerileri de geri gelir.
  useEffect(() => {
    if (!enabled) return;
    const onRestored = (e: Event) => {
      const snap = (e as CustomEvent<{ day: string; stored: Slot[]; dismissed: string[] }>).detail;
      if (snap.day !== dayRef.current) return;
      setStored(snap.stored, `kum.plan.suggestions.${snap.day}`);
      setDismissed(snap.dismissed, `kum.plan.dismissedMeetings.${snap.day}`);
    };
    window.addEventListener(PLAN_SIDECAR_RESTORED, onRestored);
    return () => window.removeEventListener(PLAN_SIDECAR_RESTORED, onRestored);
  }, [enabled, setStored, setDismissed]);

  const meetingDrafts = useMemo(
    () => (confirmed ? meetingSlots(meetings ?? [], dayStart, dayEnd, confirmed, new Set(dismissed)) : []),
    [meetings, dayStart, dayEnd, confirmed, dismissed],
  );
  const storedVisible = useMemo(
    () => (confirmed ? visibleSuggestions(stored, confirmed, meetingDrafts) : []),
    [confirmed, stored, meetingDrafts],
  );
  const drafts = useMemo(
    () => (confirmed ? [...meetingDrafts, ...storedVisible].sort((a, b) => a.start - b.start) : []),
    [confirmed, storedVisible, meetingDrafts],
  );

  /** Planı kaydeder (iyimser; hata olursa öneriler ve gizlenen toplantılar da geri alınır). */
  const save = useCallback(
    async (next: Slot[], message: string, dismissedMeetings: string[] = []) => {
      if (!confirmed) return;
      const origDay = day;
      const origStoredKey = `kum.plan.suggestions.${origDay}`;
      const origDismissedKey = `kum.plan.dismissedMeetings.${origDay}`;
      const clipped = next
        .map((b) => ({ ...b, start: Math.max(b.start, dayStart), end: Math.min(b.end, dayEnd) }))
        .filter((b) => b.end > b.start && !b.draft);
      const before = confirmed;
      const beforeStored = stored;
      const beforeDismissed = dismissed;
      setConfirmed(clipped);
      setStored(cutOut(beforeStored, clipped), origStoredKey);
      if (dismissedMeetings.length) {
        setDismissed(Array.from(new Set([...beforeDismissed, ...dismissedMeetings])), origDismissedKey);
      }
      try {
        const edited = await undoable(api.savePlan(iso(dayStart), iso(dayEnd), clipped.map(toApi), []), message);
        if (dismissedMeetings.length || beforeStored.length > 0) {
          PLAN_UNDO_SIDECAR.set(edited.undo, {
            day: origDay,
            stored: beforeStored,
            dismissed: beforeDismissed,
          });
          if (PLAN_UNDO_SIDECAR.size > 30) {
            const firstKey = PLAN_UNDO_SIDECAR.keys().next().value;
            if (firstKey !== undefined) PLAN_UNDO_SIDECAR.delete(firstKey);
          }
        }
        if (dayRef.current === origDay) load();
        // Zaman çizelgesi sütunu onaylı bloklardan gelir: yenilensin.
        edit?.onChanged();
      } catch (e) {
        if (dayRef.current === origDay) setConfirmed(before);
        setStored(beforeStored, origStoredKey);
        setDismissed(beforeDismissed, origDismissedKey);
        toast(friendlyError(e), { tone: "error" });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [confirmed, day, dayStart, dayEnd, load, edit, stored, dismissed, setStored, setDismissed],
  );

  // Kural 3c: atanan aralık o projeyle öneri olur; aynı projedeki yakın önerilerle tek öneri.
  // Projesiz (iş değil) atanan aralıkta öneri kalmaz. Dışarıdan (⌘K) plan eklenince yeniden yükle.
  useEffect(() => {
    if (!enabled) return;
    const onAssigned = (e: Event) => {
      const { start, end, projectId } = (e as CustomEvent<PlanAssigned>).detail;
      setStored((prev) => withAssigned(prev, start, end, projectId, dayStart, dayEnd));
    };
    const onChanged = () => {
      load();
    };
    const onAttended = (e: Event) => {
      const key = (e as CustomEvent<string>).detail;
      setDismissed((prev) => prev.filter((k) => k !== key));
    };
    window.addEventListener(PLAN_ASSIGNED, onAssigned);
    window.addEventListener(PLAN_CHANGED, onChanged);
    window.addEventListener(PLAN_MEETING_ATTENDED, onAttended);
    return () => {
      window.removeEventListener(PLAN_ASSIGNED, onAssigned);
      window.removeEventListener(PLAN_CHANGED, onChanged);
      window.removeEventListener(PLAN_MEETING_ATTENDED, onAttended);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, dayStart, dayEnd, load]);

  /** Öneriyi siler (V3): bilgisayar önerisi "Öner"e yeniden basılana dek, etkinlik o gün gelmez. */
  const dismiss = (d: Slot) => {
    if (d.meeting) setDismissed((prev) => [...prev, d.meeting!]);
    else setStored((prev) => cutOut(prev, [d]));
  };

  /**
   * "Öner" (kural 3): geçmişte onaylanan bloklardan öğrenen modelle bilgisayar kaydından öneriler
   * hazırlar ve saklar. Onaylı blokların ve takvim etkinliklerinin saatine öneri girmez.
   */
  const suggest = async () => {
    if (!confirmed || suggesting) return;
    const origDay = day;
    const origStoredKey = `kum.plan.suggestions.${origDay}`;
    const origDismissedKey = `kum.plan.dismissedMeetings.${origDay}`;
    setSuggesting(true);
    try {
      const [examples, allMicro, taxonomy] = await Promise.all([
        api.getPlanExamples(HISTORY_DAYS).catch(() => []),
        api.microProjects().catch(() => ({})),
        api.taxonomy().catch(() => null),
      ]);
      if (dayRef.current !== origDay) return;
      const curConfirmed = confirmedRef.current;
      if (!curConfirmed) return;
      const before = storedRef.current;
      const beforeDismissed = dismissedRef.current;
      const projectNames = new Map<string, string>();
      for (const t of taxonomy?.tags ?? []) {
        if (t.kind === "project") projectNames.set(t.id, t.name);
      }
      const model = buildModel(examples);
      const {
        windows: labeled,
        guessed,
        names,
      } = relabel(model, windows, (w) => {
        const hit = routeWindowByMicroProjects(w.title, allMicro, projectNames);
        return hit ? { projectId: hit.projectId, note: hit.microName } : null;
      });
      // Boş saatlere denk gelen, daha önce gizlenmiş katılınan/aktif takvim etkinliklerini de geri getir.
      const freshMeetings = meetingSlots(meetingsRef.current ?? [], dayStart, dayEnd, curConfirmed, new Set());
      const restoredKeys = new Set(freshMeetings.map((m) => m.meeting).filter((k): k is string => !!k));
      const restoredCount = beforeDismissed.filter((k) => restoredKeys.has(k)).length;
      if (restoredCount > 0) {
        setDismissed(
          beforeDismissed.filter((k) => !restoredKeys.has(k)),
          origDismissedKey,
        );
      }
      const list = draftSlots(labeled, dayStart, dayEnd, Date.now(), [...curConfirmed, ...freshMeetings], {
        ...PLAN_DEFAULTS,
        names,
      });
      setStored(list, origStoredKey);
      if (list.length > 0 || restoredCount > 0) setPrevStored({ stored: before, dismissed: beforeDismissed });
      toast(
        list.length === 0
          ? restoredCount > 0
            ? `${restoredCount} toplantı önerisi geri getirildi`
            : "Önerilecek yeni süre yok"
          : guessed > 0
            ? `${list.length} öneri hazırlandı (geçmişinden öğrenildi)`
            : `${list.length} öneri hazırlandı (henüz öğrenecek geçmiş yok: basit öneriler)`,
        list.length > 0 || restoredCount > 0
          ? {
              action: {
                label: "Geri al",
                run: () => {
                  setStored(before, origStoredKey);
                  setDismissed(beforeDismissed, origDismissedKey);
                  if (dayRef.current === origDay) setPrevStored(null);
                  toast("Öneriler geri alındı");
                },
              },
            }
          : undefined,
      );
    } finally {
      setSuggesting(false);
    }
  };

  /** "Öner" ile gelen bilgisayar önerilerini geri alır (önceki haline döndürür ya da temizler). */
  const clearSuggestions = () => {
    if (prevStored !== null) {
      setStored(prevStored.stored);
      setDismissed(prevStored.dismissed);
      setPrevStored(null);
      toast("Öneriler geri alındı");
    } else {
      setStored([]);
      toast("Öneriler temizlendi");
    }
  };

  const meetingSubjects = useMemo(
    () => new Set((meetings ?? []).map((m) => m.subject.trim().toLocaleLowerCase("tr")).filter(Boolean)),
    [meetings],
  );

  return {
    confirmed,
    drafts,
    save,
    dismiss,
    suggest,
    suggesting,
    clearSuggestions,
    hasStoredSuggestions: storedVisible.length > 0,
    canUndoSuggestions: prevStored !== null,
    meetingSubjects,
    dayStart,
    dayEnd,
  };
}

export type Plan = ReturnType<typeof usePlan>;

/**
 * Çakışmayan önerileri onaylar (V2): aynı saatte iki takvim toplantısı çakışıyorsa ikisini
 * birden onaylayıp kaydetmeyi bozmak yerine ilkini alır, çakışanı açıkta bırakır.
 */
export function approveAll(plan: Plan): { next: Slot[]; meetings: string[]; approved: number; skipped: number } {
  const taken = [...(plan.confirmed ?? [])];
  const meetings: string[] = [];
  let approved = 0;
  let skipped = 0;
  for (const d of plan.drafts) {
    if (taken.some((c) => c.start < d.end && d.start < c.end)) {
      skipped++;
      continue;
    }
    taken.push(confirm(d));
    if (d.meeting) meetings.push(d.meeting);
    approved++;
  }
  return { next: taken, meetings, approved, skipped };
}

/**
 * Gün planı sütunu (docs/gun-plani.md): onaylı bloklar dolu, öneriler kesik çizgili. Bloğa
 * tıklayınca proje, ad, içindeki pencereler, böl ve birleştir; kenarı sürüklenince yalnızca o
 * blok değişir; sütunda sürükleyince boş alana yeni blok çizilir. Öneriye yapılan her düzenleme
 * onu onaylar.
 */
export function PlanColumn({
  range,
  top,
  windows,
  tags,
  plan,
  className,
  children,
  onDrag,
}: {
  /** Sütunda sürükleyerek aralık seçildi (ipucunu kapatmak için). */
  onDrag?: () => void;
  range: Range;
  top: (t: number) => number;
  windows: WindowSpan[];
  tags: Map<string, Tag>;
  plan: Plan;
  className?: string;
  children?: React.ReactNode;
}) {
  const edit = useEdit();
  const projects = useMemo(() => edit?.projects ?? [], [edit]);
  const { confirmed, drafts, save, dismiss, meetingSubjects, dayStart, dayEnd } = plan;
  const [paintSel, setPaintSel] = useState<{ a: number; b: number; x: number; y: number } | null>(null);
  // Menüden "Böl" seçilen blok: bir sonraki tıklama bölme yeridir (kural 8).
  const [splitting, setSplitting] = useState<string | null>(null);
  useEffect(() => {
    if (!splitting) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setSplitting(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [splitting]);
  useEffect(() => {
    setPaintSel(null);
    setSplitting(null);
  }, [dayStart]);
  useEffect(() => {
    void warmRecentPlanBlocks();
  }, []);
  const all = useMemo(() => [...(confirmed ?? []), ...drafts].sort((a, b) => a.start - b.start), [confirmed, drafts]);
  const placedAll = useMemo(() => placeOverlapLanes(all), [all]);

  /** Düzenlemeden önce ilgili önerileri onaylı bloğa çevirir: onaylı liste, yeni kimlikler ve onaylanan toplantılar. */
  const materialize = (ids: string[]): [Slot[], Map<string, string>, string[]] => {
    const map = new Map<string, string>();
    const list = (confirmed ?? []).slice();
    const meetings: string[] = [];
    for (const d of drafts) {
      if (!ids.includes(d.id)) continue;
      if (d.meeting) meetings.push(d.meeting);
      const c = confirm(d);
      map.set(d.id, c.id);
      list.push(c);
    }
    return [list, map, meetings];
  };
  const idOf = (map: Map<string, string>, id: string) => map.get(id) ?? id;

  const actions: PlanActions = {
    setProject: (b, projectId, pendingNote) => {
      const [list, map, meetings] = materialize([b.id]);
      if (projectId && projectId !== NO_PROJECT) rememberRecent(projectId);
      const patch = pendingNote !== undefined ? { projectId, note: pendingNote } : { projectId };
      void save(update(list, idOf(map, b.id), patch), `${projectName(projectId, tags)} olarak kaydedildi`, meetings);
    },
    setNote: (b, note) => {
      const [list, map, meetings] = materialize([b.id]);
      void save(update(list, idOf(map, b.id), { note }), "Ad kaydedildi", meetings);
    },
    approve: (b, pendingNote) => {
      const [list, map, meetings] = materialize([b.id]);
      const next = pendingNote !== undefined ? update(list, idOf(map, b.id), { note: pendingNote }) : list;
      void save(next, "Blok onaylandı", meetings);
    },
    startSplit: (b) => setSplitting(b.id),
    split: (b, t) => {
      setSplitting(null);
      const [list, map, meetings] = materialize([b.id]);
      const next = split(list, idOf(map, b.id), snap(t));
      if (next === list) return;
      void save(next, `${time(snap(t))}'de bölündü`, meetings);
    },
    merge: (b, dir) => {
      const i = all.findIndex((x) => x.id === b.id);
      const other = all[dir === "prev" ? i - 1 : i + 1];
      if (!other) return;
      const [list, map, meetings] = materialize([b.id, other.id]);
      void save(mergeWith(list, idOf(map, b.id), dir), "Bloklar birleşti", meetings);
    },
    remove: (b) => {
      if (b.draft) dismiss(b);
      else void save(remove(confirmed ?? [], b.id), "Blok kaldırıldı; yeri boş kalır");
    },
    resize: (b, edge, t) => {
      const [list, map, meetings] = materialize([b.id]);
      const clampedT = Math.max(dayStart, Math.min(dayEnd, snap(t)));
      const nowCap = Math.min(Math.max(snap(Date.now()), b.end), dayEnd);
      const next = resize(list, idOf(map, b.id), edge, clampedT, nowCap);
      if (next === list) return;
      void save(next, "Blok değişti", meetings);
    },
    move: (b, targetStart) => {
      const [list, map, meetings] = materialize([b.id]);
      const maxEnd = Math.min(Math.max(snap(Date.now()), b.end), dayEnd);
      const next = move(list, idOf(map, b.id), snap(targetStart), dayStart, maxEnd);
      if (next === list) return;
      void save(next, "Blok taşındı", meetings);
    },
  };

  const neighbors = (b: Slot) => {
    const i = all.findIndex((x) => x.id === b.id);
    return { prev: i > 0, next: i >= 0 && i < all.length - 1 };
  };

  return (
    <>
      <Column
        range={range}
        className={className}
        onRange={(a, b, x, y) => {
          if (!confirmed) return;
          onDrag?.();
          const start = fromWallMs(a, dayStart);
          const end = Math.min(fromWallMs(b, dayStart), Date.now());
          if (end - start < 5 * 60_000) {
            return toast("Gelecekteki bir saat için blok çizilemez");
          }
          setPaintSel({ a: start, b: end, x, y });
        }}
      >
        {placedAll.map(({ item: b, lane, lanes }) => (
          <PlanBlockView
            key={b.id}
            b={b}
            lane={lane}
            lanes={lanes}
            tags={tags}
            projects={projects}
            windows={windows}
            top={top}
            hourPx={range.px}
            dayStart={dayStart}
            dayEnd={dayEnd}
            actions={actions}
            neighbors={neighbors(b)}
            splitting={splitting === b.id}
          />
        ))}
        {paintSel &&
          (() => {
            const end = Math.min(paintSel.b, Date.now());
            const y0 = top(paintSel.a);
            return (
              <span
                aria-hidden
                className="pointer-events-none absolute inset-x-0.5 z-10 grid place-items-center rounded-[5px] border-2 border-dashed border-primary/60 bg-primary/10 text-[11px] font-medium text-primary tabular"
                style={{ top: y0, height: Math.max(14, top(end) - y0 - 2) }}
              >
                {time(paintSel.a)} – {time(end)}
              </span>
            );
          })()}
        {children}
      </Column>
      {paintSel && (
        <PaintMenu
          sel={paintSel}
          projects={projects}
          windows={windows}
          meetingSubjects={meetingSubjects}
          onClose={() => setPaintSel(null)}
          onPick={(projectId, note) => {
            const { a, b } = paintSel;
            setPaintSel(null);
            if (!confirmed) return;
            const end = Math.min(b, Date.now());
            if (projectId && projectId !== NO_PROJECT) rememberRecent(projectId);
            const next = draw(confirmed, a, end, projectId, note ?? "");
            if (next === confirmed) return toast("Burada boş yer yok: yeni blok yalnızca boş alana çizilir");
            void save(next, `${projectName(projectId, tags)} bloğu eklendi`);
          }}
        />
      )}
    </>
  );
}

/** Daha önce zaman çizelgesine yazılan açıklamalar ve son onaylı bloklar; veri değişince tazelenir. */
let pastNames: Promise<string[]> | null = null;
let recentPlanCache: Promise<PlanBlock[]> | null = null;
let recentPlanSnapshot: PlanBlock[] = [];
const PRESET_LOOKBACK_MS = 45 * 86_400_000;
if (typeof window !== "undefined") {
  window.addEventListener(CHANGED, () => {
    pastNames = null;
    recentPlanCache = null;
  });
}

function warmRecentPlanBlocks(): Promise<PlanBlock[]> {
  if (!recentPlanCache) {
    const end = new Date();
    const start = new Date(end.getTime() - PRESET_LOOKBACK_MS);
    recentPlanCache = api
      .getPlan(start.toISOString(), end.toISOString())
      .then((list) => {
        recentPlanSnapshot = list;
        return list;
      })
      .catch(() => {
        recentPlanCache = null;
        return recentPlanSnapshot;
      });
  }
  return recentPlanCache;
}

function useRecentPlanBlocks(): PlanBlock[] {
  const [blocks, setBlocks] = useState<PlanBlock[]>(() => recentPlanSnapshot);
  const load = useCallback(() => {
    void warmRecentPlanBlocks().then(setBlocks);
  }, []);
  useEffect(load, [load]);
  useChanged(() => {
    recentPlanCache = null;
    load();
  });
  return blocks;
}

function usePastNames(): string[] {
  const [names, setNames] = useState<string[]>([]);
  const load = useCallback(() => {
    pastNames ??= api.timesheetDetails().catch(() => {
      pastNames = null;
      return [];
    });
    void pastNames.then((n) => setNames(n));
  }, []);
  useEffect(load, [load]);
  useChanged(() => {
    pastNames = null;
    load();
  });
  return names;
}

type PlanActions = {
  setProject: (b: Slot, projectId: string | null, pendingNote?: string) => void;
  setNote: (b: Slot, note: string) => void;
  approve: (b: Slot, pendingNote?: string) => void;
  startSplit: (b: Slot) => void;
  split: (b: Slot, t: number) => void;
  merge: (b: Slot, dir: "prev" | "next") => void;
  remove: (b: Slot) => void;
  resize: (b: Slot, edge: "start" | "end", t: number) => void;
  move: (b: Slot, targetStart: number) => void;
};

function projectName(projectId: string | null, tags: Map<string, Tag>) {
  if (projectId === NO_PROJECT) return "Projesiz";
  return (projectId && tags.get(projectId)?.name) || UNASSIGNED;
}

/** Bloğun başlığı: verilen adı, yoksa projesi, o da yoksa içinde en çok süren pencere. */
function titleOf(b: Slot, tags: Map<string, Tag>, windows: WindowSpan[]) {
  if (b.note.trim()) return b.note.trim();
  if (b.projectId === NO_PROJECT) return "Projesiz";
  if (b.projectId) return tags.get(b.projectId)?.name ?? "Silinen proje";
  return topWindow(windows, b.start, b.end)?.title ?? UNASSIGNED;
}

function PlanBlockView({
  b,
  lane,
  lanes,
  tags,
  projects,
  windows,
  top,
  hourPx,
  dayStart,
  dayEnd,
  actions,
  neighbors,
  splitting,
}: {
  b: Slot;
  lane: number;
  lanes: number;
  tags: Map<string, Tag>;
  projects: Tag[];
  windows: WindowSpan[];
  top: (t: number) => number;
  hourPx: number;
  dayStart: number;
  dayEnd: number;
  actions: PlanActions;
  neighbors: { prev: boolean; next: boolean };
  /** "Böl" seçildi: bloğa tıklanan yer bölme yeridir. */
  splitting: boolean;
}) {
  const [open, setOpen] = useState(false);
  // Bölme modunda imlecin gösterdiği bölme yeri (ms).
  const [cut, setCut] = useState<number | null>(null);
  useEffect(() => setCut(null), [splitting]);
  // Sürüklenen kenar (boyutlandırma) ya da bloğun tamamı (taşıma) ve şu anki konumu (ms).
  const [drag, setDrag] = useState<
    { kind: "resize"; edge: "start" | "end"; y0: number; at: number } | { kind: "move"; y0: number; at: number } | null
  >(null);
  const movePending = useRef<{ y0: number; pointerId: number } | null>(null);
  const swallowClick = useRef(false);
  const origDur = b.end - b.start;
  const start = drag?.kind === "move" ? drag.at : drag?.kind === "resize" && drag.edge === "start" ? drag.at : b.start;
  const end =
    drag?.kind === "move" ? drag.at + origDur : drag?.kind === "resize" && drag.edge === "end" ? drag.at : b.end;
  const y = top(start);
  const height = Math.max(6, top(end) - y - 2);
  const project = b.projectId && b.projectId !== NO_PROJECT ? tags.get(b.projectId) : undefined;
  const color = project ? tagColor(project) : "var(--muted-foreground)";
  const title = titleOf(b, tags, windows);
  const span = formatDuration((end - start) / 1000);
  const summary = `${title} · ${time(start)}–${time(end)} · ${span}${b.draft ? " · öneri" : ""}`;
  const full = height >= FULL_LABEL_PX;
  const label = height >= LABEL_MIN_PX;

  const lanePos =
    lanes > 1
      ? {
          left: `calc(${(lane / lanes) * 100}% + 2px)`,
          width: `calc(${100 / lanes}% - 4px)`,
        }
      : undefined;

  const handle = (edge: "start" | "end") => (
    <span
      aria-hidden
      className={cn(
        "group/h absolute z-[5] flex h-2 cursor-ns-resize justify-center",
        lanes <= 1 && "inset-x-1",
        edge === "end" && "items-end",
      )}
      style={{ top: edge === "start" ? y - 2 : y + height - 6, ...lanePos }}
      title="Sürükle: yalnızca bu blok değişir, yandaki bloğun kenarında durur"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        setOpen(false);
        e.currentTarget.setPointerCapture(e.pointerId);
        setDrag({ kind: "resize", edge, y0: e.clientY, at: edge === "start" ? b.start : b.end });
      }}
      onPointerMove={(e) => {
        if (!drag || drag.kind !== "resize") return;
        const base = drag.edge === "start" ? b.start : b.end;
        const dy = e.clientY - drag.y0;
        const at =
          Math.abs(dy) < DRAG_MIN_PX
            ? base
            : snap(fromWallMs(wallMs(base, dayStart) + (dy / hourPx) * HOUR_MS, dayStart));
        const clamped =
          drag.edge === "start"
            ? Math.max(dayStart, Math.min(at, b.end - 5 * 60_000))
            : Math.min(dayEnd, Math.max(at, b.start + 5 * 60_000));
        const capped = drag.edge === "start" ? clamped : Math.min(clamped, Math.max(snap(Date.now()), b.end));
        if (capped !== drag.at) setDrag({ ...drag, at: capped });
      }}
      onPointerUp={() => {
        if (!drag || drag.kind !== "resize") return;
        setDrag(null);
        const base = drag.edge === "start" ? b.start : b.end;
        if (drag.at !== base) actions.resize(b, drag.edge, drag.at);
      }}
      onPointerCancel={() => setDrag(null)}
    >
      <i className="mx-auto h-[3px] w-6 rounded-full bg-foreground/40 opacity-0 transition-opacity group-hover/h:opacity-100" />
    </span>
  );

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-plan={b.draft ? "draft" : "block"}
            className={cn(
              "absolute overflow-hidden rounded-[5px] px-1.5 text-left transition-[filter] hover:brightness-95 focus-visible:outline-2 focus-visible:outline-ring data-[state=open]:ring-2 data-[state=open]:ring-[var(--cat)] dark:hover:brightness-125",
              lanes <= 1 && "inset-x-0.5",
              b.draft ? "border border-dashed" : "border-l-[3px]",
              drag && "ring-2 ring-[var(--cat)]",
              drag?.kind === "move" && "z-20 cursor-grabbing shadow-md",
            )}
            onPointerDown={(e) => {
              swallowClick.current = false;
              if (splitting || e.button !== 0) return;
              e.stopPropagation();
              movePending.current = { y0: e.clientY, pointerId: e.pointerId };
            }}
            onPointerMove={(e) => {
              const p = movePending.current;
              const maxEnd = Math.min(Math.max(snap(Date.now()), b.end), dayEnd);
              const clampStart = (t: number) => Math.max(dayStart, Math.min(t, maxEnd - origDur));
              if (p) {
                if (e.buttons === 0) {
                  movePending.current = null;
                  return;
                }
                const dy = e.clientY - p.y0;
                if (Math.abs(dy) >= DRAG_MIN_PX) {
                  movePending.current = null;
                  setOpen(false);
                  e.currentTarget.setPointerCapture(p.pointerId);
                  const at = clampStart(
                    snap(fromWallMs(wallMs(b.start, dayStart) + (dy / hourPx) * HOUR_MS, dayStart)),
                  );
                  setDrag({ kind: "move", y0: p.y0, at });
                }
              } else if (drag?.kind === "move") {
                const dy = e.clientY - drag.y0;
                const at = clampStart(snap(fromWallMs(wallMs(b.start, dayStart) + (dy / hourPx) * HOUR_MS, dayStart)));
                if (at !== drag.at) setDrag({ ...drag, at });
              }
            }}
            onPointerUp={() => {
              movePending.current = null;
              if (drag?.kind !== "move") return;
              swallowClick.current = true;
              const target = drag.at;
              setDrag(null);
              if (target !== b.start) actions.move(b, target);
            }}
            onPointerCancel={() => {
              movePending.current = null;
              if (drag?.kind === "move") setDrag(null);
            }}
            onClick={(e) => {
              if (!swallowClick.current) return;
              swallowClick.current = false;
              e.preventDefault();
              e.stopPropagation();
            }}
            style={{
              top: y,
              height,
              ...lanePos,
              ["--cat" as string]: color,
              borderColor: b.draft ? `color-mix(in srgb, ${color} 60%, transparent)` : color,
              background: b.draft
                ? `repeating-linear-gradient(135deg, color-mix(in srgb, ${color} 14%, transparent) 0 6px, transparent 6px 12px), var(--card)`
                : project
                  ? `color-mix(in srgb, ${color} 22%, var(--card))`
                  : `${HATCH}, var(--card)`,
            }}
            title={`${summary}\nTıkla: proje, ad, onayla, böl, birleştir · Sürükle: taşı · Kenar: boyut`}
            aria-label={label ? undefined : summary}
          >
            {label && (
              <span className={cn("relative flex h-full flex-col", full ? "py-1" : "justify-center")}>
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-[11px] leading-tight font-semibold">{title}</span>
                  {b.draft && (
                    <span className="shrink-0 rounded-full border border-dashed px-1 text-[9px] leading-tight text-muted-foreground">
                      öneri
                    </span>
                  )}
                  {!full && <span className="ml-auto shrink-0 text-[10px] text-muted-foreground tabular">{span}</span>}
                </span>
                {full && (
                  <span className="truncate text-[10px] leading-tight text-muted-foreground tabular">
                    {b.note.trim() && b.projectId && `${projectName(b.projectId, tags)} · `}
                    {time(start)}–{time(end)} · {span}
                  </span>
                )}
              </span>
            )}
          </button>
        </PopoverTrigger>
        <PopoverContent side="right" align="start" className="w-80">
          <PlanDetails
            b={b}
            tags={tags}
            projects={projects}
            windows={windows}
            actions={actions}
            neighbors={neighbors}
            onDone={() => setOpen(false)}
          />
        </PopoverContent>
      </Popover>
      {handle("start")}
      {handle("end")}
      {drag && (
        <ResizePill
          y={drag.kind === "move" ? y + height / 2 : drag.edge === "start" ? y : y + height}
          start={start}
          end={end}
          color={color}
          origDurationMs={drag.kind === "resize" ? origDur : undefined}
          guideY={drag.kind === "resize" ? (drag.edge === "start" ? y : y + height) : undefined}
        />
      )}
      {splitting && (
        <div
          role="button"
          tabIndex={0}
          aria-label={`${title}: bölmek için tıkla`}
          data-plan-split
          className={cn(
            "absolute z-[6] cursor-row-resize rounded-[5px] ring-2 ring-[var(--cat)]",
            lanes <= 1 && "inset-x-0.5",
          )}
          style={{ top: y, height, ...lanePos, ["--cat" as string]: color }}
          title="Bölmek istediğin yere tıkla (Esc: vazgeç)"
          onPointerMove={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            const t = snap(b.start + ((e.clientY - r.top) / r.height) * (b.end - b.start));
            setCut(t > b.start && t < b.end ? t : null);
          }}
          onPointerLeave={() => setCut(null)}
          // Sütunun sürükleyerek çizmesi başlamasın.
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            actions.split(b, b.start + ((e.clientY - r.top) / r.height) * (b.end - b.start));
          }}
          onKeyDown={(e) => e.key === "Enter" && actions.split(b, (b.start + b.end) / 2)}
        >
          {cut !== null && (
            <span
              className="pointer-events-none absolute inset-x-0 border-t-2 border-dashed border-foreground"
              style={{ top: top(cut) - y }}
            >
              <span className="absolute -top-2.5 right-1 rounded bg-foreground px-1 text-[9px] text-background tabular">
                {time(cut)}
              </span>
            </span>
          )}
        </div>
      )}
    </>
  );
}

function PlanDetails({
  b,
  tags,
  projects,
  windows,
  actions,
  neighbors,
  onDone,
}: {
  b: Slot;
  tags: Map<string, Tag>;
  projects: Tag[];
  windows: WindowSpan[];
  actions: PlanActions;
  neighbors: { prev: boolean; next: boolean };
  onDone: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [note, setNote] = useState(b.note);
  useEffect(() => setNote(b.note), [b.note]);
  const [quick] = useState(() => quickProjects(projects));
  const apps = useMemo(() => blockWindows(windows, iso(b.start), iso(b.end)).slice(0, 4), [windows, b.start, b.end]);
  // Ad önerileri: yalnızca daha önce zaman çizelgesine girilmiş açıklamalardan gelir (pencere başlıkları yok).
  const past = usePastNames();
  const suggestions = useMemo(() => {
    const q = note.trim().toLocaleLowerCase("tr");
    const unique = [...new Set(past.map((d) => d.trim()).filter(Boolean))];
    return unique
      .filter((d) => {
        const low = d.toLocaleLowerCase("tr");
        return low !== q && (!q || low.includes(q));
      })
      .slice(0, 5);
  }, [past, note]);
  const run = (f: () => void) => {
    onDone();
    f();
  };
  return (
    <div ref={containerRef} className="space-y-3">
      <div>
        <div className="flex items-center justify-between gap-3">
          <strong className="truncate text-sm">{titleOf(b, tags, windows)}</strong>
          <span className="text-sm font-semibold tabular">{formatDuration((b.end - b.start) / 1000)}</span>
        </div>
        <p className="mt-0.5 text-xs text-muted-foreground tabular">
          {time(b.start)} – {time(b.end)}
          {b.draft && (b.meeting ? " · öneri: takvim etkinliği" : " · öneri: bilgisayar kaydından")}
        </p>
      </div>
      <label className="block space-y-1.5">
        <span className="block text-[11px] text-muted-foreground">Blok adı · zaman çizelgesinde açıklama olur</span>
        <input
          value={note}
          placeholder={b.projectId ? projectName(b.projectId, tags) : "Açıklama yaz"}
          aria-label="Blok adı"
          autoComplete="off"
          className="h-8 w-full rounded-md border bg-transparent px-2 text-sm"
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
            else if (e.key === "Escape") setNote(b.note);
          }}
          onBlur={(e) => {
            if (e.relatedTarget && containerRef.current?.contains(e.relatedTarget as Node)) return;
            if (e.currentTarget.value.trim() !== b.note && note === e.currentTarget.value) {
              actions.setNote(b, note.trim());
            }
          }}
        />
        {suggestions.length > 0 && (
          <div className="flex flex-wrap gap-1 pt-0.5">
            {suggestions.map((text) => (
              <button
                key={text}
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setNote(text);
                  if (text !== b.note) actions.setNote(b, text);
                }}
                className="max-w-full truncate rounded-full border border-border/70 bg-muted/50 px-2 py-0.5 text-[10.5px] text-foreground/85 transition-colors hover:border-primary/50 hover:bg-primary/10 hover:text-foreground"
                title={`Açıklamayı doldur: ${text}`}
              >
                {text}
              </button>
            ))}
          </div>
        )}
      </label>
      <div className="grid gap-1" role="group" aria-label="Proje">
        {[
          ...quick,
          ...(b.projectId && !quick.some((p) => p.id === b.projectId)
            ? projects.filter((p) => p.id === b.projectId)
            : []),
        ].map((p) => (
          <button
            key={p.id}
            type="button"
            aria-pressed={b.projectId === p.id}
            className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-sm hover:bg-accent aria-pressed:bg-accent aria-pressed:font-semibold"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => run(() => actions.setProject(b, p.id, note.trim()))}
          >
            <i className="size-2.5 shrink-0 rounded-full" style={{ background: tagColor(p) }} />
            <span className="truncate">{p.name}</span>
            {b.projectId === p.id && <Check className="ml-auto size-3.5" />}
          </button>
        ))}
        <ProjectSelect
          value=""
          projects={projects}
          placeholder="Başka proje…"
          extra={[{ value: NO_PROJECT, label: "Projesiz (iş değil)" }]}
          className="w-full"
          onChange={(v) => run(() => actions.setProject(b, v, note.trim()))}
        />
      </div>
      {apps.length > 0 && (
        <ul className="space-y-1 rounded-md border border-border/60 bg-muted/35 p-2 text-xs text-muted-foreground">
          {apps.map((a) => (
            <li
              key={a.appId}
              className="flex items-center gap-1.5"
              title={a.windows[0]?.title ? `${a.appName} · ${a.windows[0].title}` : a.appName}
            >
              <AppIcon appId={a.appId} name={a.appName} size={14} />
              <span className="min-w-0 flex-1 truncate text-foreground/85">{a.appName}</span>
              <span className="shrink-0 tabular">{formatDuration(a.seconds)}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-1.5">
        {b.draft && (
          <Button
            size="sm"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => run(() => actions.approve(b, note.trim()))}
          >
            <Check /> Onayla
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          disabled={b.end - b.start < 10 * 60_000}
          title="Sonra blokta bölmek istediğin yere tıkla"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => run(() => actions.startSplit(b))}
        >
          <Scissors /> Böl
        </Button>
        {neighbors.prev && (
          <Button
            size="sm"
            variant="outline"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => run(() => actions.merge(b, "prev"))}
          >
            <Combine /> Üsttekiyle
          </Button>
        )}
        {neighbors.next && (
          <Button
            size="sm"
            variant="outline"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => run(() => actions.merge(b, "next"))}
          >
            <Combine /> Alttakiyle
          </Button>
        )}
        <Button
          size="icon-sm"
          variant="ghost"
          className="text-muted-foreground hover:text-destructive"
          aria-label={b.draft ? "Öneriyi sil" : "Bloğu kaldır"}
          title={
            b.draft
              ? b.meeting
                ? "Öneriyi sil (bu etkinlik bugün bir daha önerilmez)"
                : 'Öneriyi sil ("Öner"e yeniden basılana dek gelmez)'
              : "Bloğu kaldır (yeri boş kalır; bilgisayar kaydı silinmez)"
          }
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => run(() => actions.remove(b))}
        >
          <Trash2 />
        </Button>
      </div>
    </div>
  );
}

type BlockPreset = {
  project: Tag;
  note: string;
  count: number;
  lastMs: number;
  isMeetingLike: boolean;
};

/** Sürükleyerek seçilen aralığın hızlı oluşturma menüsü (tek tıkla şablon, proje hapları ya da 1–4 tuşları). */
function PaintMenu({
  sel,
  projects,
  windows,
  meetingSubjects,
  onPick,
  onClose,
}: {
  sel: { a: number; b: number; x: number; y: number };
  projects: Tag[];
  windows: WindowSpan[];
  meetingSubjects: Set<string>;
  onPick: (projectId: string | null, note?: string) => void;
  onClose: () => void;
}) {
  const [quick] = useState(() => quickProjects(projects));
  const [note, setNote] = useState("");
  const menuRef = useRef<HTMLDivElement>(null);
  useFocusTrap(menuRef, true, { initialFocus: "first-button" });
  const recentBlocks = useRecentPlanBlocks();
  const past = usePastNames();
  const rangeEnd = Math.min(sel.b, Date.now());
  const apps = useMemo(
    () => blockWindows(windows, iso(sel.a), iso(rangeEnd)).filter((a) => a.appId !== "kum.idle" && a.seconds >= 10),
    [windows, sel.a, rangeEnd],
  );

  const allPresets = useMemo(() => {
    const byProject = new Map(projects.map((p) => [p.id, p]));
    const map = new Map<string, BlockPreset>();
    for (const b of recentBlocks) {
      const trimmed = (b.note ?? "").trim();
      if (!b.projectId || b.projectId === NO_PROJECT || !trimmed) continue;
      const proj = byProject.get(b.projectId);
      if (!proj) continue;
      const low = trimmed.toLocaleLowerCase("tr");
      const key = `${proj.id}\u0000${low}`;
      const startMs = Date.parse(b.start) || 0;
      const existing = map.get(key);
      if (existing) {
        existing.count += 1;
        if (startMs >= existing.lastMs) {
          existing.lastMs = startMs;
          existing.note = trimmed;
        }
      } else {
        const isMeetingLike = meetingSubjects.has(low) || /\b(int|internal|iç)\s+sync\b/i.test(low);
        map.set(key, { project: proj, note: trimmed, count: 1, lastMs: startMs, isMeetingLike });
      }
    }
    const now = Date.now();
    const score = (x: BlockPreset) => {
      const daysAgo = Math.max(0, (now - x.lastMs) / 86_400_000);
      return 1 / (1 + daysAgo / 14) + Math.min(x.count, 8) * 0.06;
    };
    const ranked = [...map.values()].sort((a, b) => {
      if (a.isMeetingLike !== b.isMeetingLike) return a.isMeetingLike ? 1 : -1;
      return score(b) - score(a);
    });
    if (ranked.length === 0 && projects.length === 1 && past.length > 0) {
      const only = projects[0];
      const unique = [...new Set(past.map((d) => d.trim()).filter(Boolean))];
      return unique.slice(0, 4).map((text, idx) => ({
        project: only,
        note: text,
        count: 1,
        lastMs: now - idx * 1000,
        isMeetingLike: meetingSubjects.has(text.toLocaleLowerCase("tr")),
      }));
    }
    return ranked;
  }, [recentBlocks, projects, meetingSubjects, past]);

  const q = note.trim().toLocaleLowerCase("tr");
  const visiblePresets = useMemo(() => {
    if (!q) return allPresets.slice(0, 3);
    return allPresets
      .filter((pr) => {
        const lowNote = pr.note.toLocaleLowerCase("tr");
        const lowProj = pr.project.name.toLocaleLowerCase("tr");
        return lowNote !== q && (lowNote.includes(q) || lowProj.includes(q));
      })
      .slice(0, 4);
  }, [allPresets, q]);

  const remainingProjects = useMemo(
    () => projects.filter((p) => !quick.some((qp) => qp.id === p.id)),
    [projects, quick],
  );

  useEffect(() => {
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    const onQuickKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      if ((e.target as HTMLElement | null)?.closest("input, textarea, select")) return;
      const n = Number(e.key);
      if (!(n >= 1 && n <= quick.length)) return;
      e.preventDefault();
      e.stopPropagation();
      onPick(quick[n - 1].id, note.trim());
    };
    window.addEventListener("keydown", onQuickKey, true);
    window.addEventListener("keydown", onEscape);
    return () => {
      window.removeEventListener("keydown", onQuickKey, true);
      window.removeEventListener("keydown", onEscape);
    };
  }, [quick, onPick, onClose, note]);

  const margin = 12;
  const width = 304;
  const [pos, setPos] = useState(() => ({
    left: Math.max(margin, Math.min(sel.x + 12, window.innerWidth - width - margin)),
    top: Math.max(margin, Math.min(sel.y, window.innerHeight - 480)),
  }));

  useLayoutEffect(() => {
    const updatePos = () => {
      const el = menuRef.current;
      const h = el ? el.offsetHeight : 480;
      const nextLeft = Math.max(margin, Math.min(sel.x + 12, window.innerWidth - width - margin));
      const nextTop = Math.max(margin, Math.min(sel.y, window.innerHeight - h - margin));
      setPos((prev) => (prev.left === nextLeft && prev.top === nextTop ? prev : { left: nextLeft, top: nextTop }));
    };
    updatePos();
    window.addEventListener("resize", updatePos);
    return () => window.removeEventListener("resize", updatePos);
  }, [sel.x, sel.y, visiblePresets.length, apps.length, quick.length]);

  return (
    <>
      <div className="fixed inset-0 z-40" onPointerDown={onClose} />
      <div
        ref={menuRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Aralığı ata"
        className="fixed z-50 max-h-[calc(100vh-24px)] space-y-2.5 overflow-y-auto rounded-xl border border-border/80 bg-popover p-3 text-popover-foreground shadow-xl outline-none"
        style={{
          left: pos.left,
          top: pos.top,
          width: Math.min(width, Math.max(240, window.innerWidth - margin * 2)),
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="text-[13px] font-semibold text-foreground tabular">
              {time(sel.a)} – {time(rangeEnd)}
            </span>
            <span className="truncate text-xs text-muted-foreground">Hızlı oluştur</span>
          </div>
          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] font-semibold text-foreground/90 tabular">
            {formatDuration((rangeEnd - sel.a) / 1000)}
          </span>
        </div>

        {apps.length > 0 && (
          <div className="space-y-1 rounded-lg border border-border/60 bg-muted/35 px-2.5 py-1.5">
            <ul className="space-y-1 text-xs">
              {apps.slice(0, 3).map((a) => {
                const topTitle = a.windows[0]?.title?.trim();
                return (
                  <li
                    key={a.appId}
                    className="flex items-center gap-1.5"
                    title={topTitle && topTitle !== a.appName ? `${a.appName} · ${topTitle}` : a.appName}
                  >
                    <AppIcon appId={a.appId} name={a.appName} size={14} />
                    <span className="min-w-0 flex-1 truncate font-medium text-foreground/90">{a.appName}</span>
                    <span className="shrink-0 text-muted-foreground tabular">{formatDuration(a.seconds)}</span>
                  </li>
                );
              })}
              {apps.length > 3 && (
                <li className="text-[10.5px] text-muted-foreground">+{apps.length - 3} diğer uygulama</li>
              )}
            </ul>
          </div>
        )}

        {visiblePresets.length > 0 && (
          <div className="space-y-1" role="group" aria-label="Son işlerden ekle">
            <div className="text-[11px] font-medium text-muted-foreground">
              {q ? "Eşleşen son işler" : "Tek tıkla son işlerden ekle"}
            </div>
            <div className="space-y-1">
              {visiblePresets.map((pr) => (
                <button
                  key={`${pr.project.id}:${pr.note}`}
                  type="button"
                  onClick={() => onPick(pr.project.id, pr.note)}
                  className="flex w-full min-w-0 items-center gap-2 rounded-lg border border-border/70 bg-background/60 px-2.5 py-1.5 text-left text-xs transition-colors hover:border-border hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  title={`${pr.project.name} · ${pr.note} olarak ekle`}
                >
                  <i className="size-2 shrink-0 rounded-full" style={{ background: tagColor(pr.project) }} />
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground">{pr.note}</span>
                  <span className="shrink-0 text-[11px] text-muted-foreground">{pr.project.name}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className={cn("space-y-2", visiblePresets.length > 0 && "border-t border-border/70 pt-2.5")}>
          <div className="relative">
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && quick[0]) {
                  e.preventDefault();
                  onPick(quick[0].id, note.trim());
                }
              }}
              placeholder={allPresets.length > 0 ? "Veya yeni açıklama yaz…" : "Açıklama yaz (isteğe bağlı)…"}
              aria-label="Yeni blok açıklaması"
              autoComplete="off"
              className={cn(
                "h-7.5 w-full rounded-lg border border-border/80 bg-background/60 px-2.5 text-xs placeholder:text-muted-foreground focus:border-primary focus:ring-2 focus:ring-primary/20 focus:outline-none",
                note.trim() && quick[0] && "pr-16",
              )}
            />
            {note.trim() && quick[0] && (
              <span className="pointer-events-none absolute inset-y-0 right-2 flex items-center text-[10.5px] text-muted-foreground">
                ↵ {quick[0].name}
              </span>
            )}
          </div>

          {quick.length > 0 && (
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Projeye ata">
              {quick.map((p, i) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => onPick(p.id, note.trim())}
                  className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full border border-border/80 bg-muted/55 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-border hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  title={`${p.name} (${i + 1})`}
                >
                  <i className="size-2 shrink-0 rounded-full" style={{ background: tagColor(p) }} />
                  <span className="truncate">{p.name}</span>
                  <kbd className="shrink-0 font-sans text-[10px] text-muted-foreground tabular">{i + 1}</kbd>
                </button>
              ))}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-0.5">
            <button
              type="button"
              onClick={() => onPick(NO_PROJECT, note.trim())}
              className="rounded px-1 py-0.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              Projesiz (iş değil)
            </button>
            {(remainingProjects.length > 0 || quick.length === 0) && (
              <ProjectSelect
                value=""
                projects={remainingProjects.length > 0 ? remainingProjects : projects}
                placeholder={quick.length ? "Başka proje…" : "Projeye ata…"}
                className="h-7 w-36 text-xs"
                onChange={(v) => onPick(v, note.trim())}
              />
            )}
          </div>
        </div>
      </div>
    </>
  );
}
