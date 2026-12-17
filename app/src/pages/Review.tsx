import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FileSpreadsheet, FolderKanban, Zap } from "lucide-react";
import { api, formatDuration, type Report, type RuleField, type Unassigned, type UnassignedGroup } from "../api";
import { Button } from "../components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs";
import { addDays, formatDate, isoDate, parseIsoDate, startOfWeek, today } from "../lib/dates";
import { friendlyError, notifyChanged, toast, undoable, useChanged } from "../lib/feedback";
import { rememberRecent } from "../lib/projectOptions";
import { useLatest } from "../lib/latest";
import { buildGroupSlots, findNeighborContext, slotsForGroup, type TimeSlot } from "./review/context";
import { DayStrip } from "./review/DayStrip";
import { pickRowChoices, ReviewRow } from "./review/ReviewRow";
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

/**
 * Gözden geçir: günün/dönemin proje dağılımı ve saatlik zaman şeridiyle birlikte,
 * projesiz kalan uygulama ve sitelerin bağlamlı gelen kutusu.
 */
export default function Review({
  range,
  onOpenTimesheet,
  onOpenProjects,
}: {
  /** Verilirse sayfa bu aralıkla açılır; sekmelerden biri seçilince bırakılır. */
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
  const [data, setData] = useState<Unassigned | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [pending, setPending] = useState<string[]>([]);
  const [ignored, setIgnored] = useState<string[]>([]);
  const [hoveredSlots, setHoveredSlots] = useState<TimeSlot[]>([]);
  const [error, setError] = useState<string | null>(null);
  // İşlem yapılan satır yanıt beklenmeden gizlenir; hata olursa geri gelir.
  const hidden = useRef(new Map<string, boolean>());
  const [hiddenRev, redraw] = useState(0);

  const begin = useLatest();
  const shown = useRef("");
  const periodKey = `${start}/${days}`;
  const periodKeyRef = useRef(periodKey);
  periodKeyRef.current = periodKey;

  const load = useCallback(() => {
    const current = begin();
    const key = `${start}/${days}`;
    if (shown.current !== key) {
      hidden.current.clear();
      setData(null);
      setReport(null);
      setHoveredSlots([]);
    }
    api.unassigned(start, days).then(
      (u) => {
        if (!current()) return;
        shown.current = key;
        for (const [k, settled] of hidden.current) if (settled) hidden.current.delete(k);
        setData(u);
        setError(null);
      },
      (e) => current() && setError(friendlyError(e)),
    );
    api.report(start, days, false).then(
      (r) => current() && setReport(r),
      () => {},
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
  const slotMap = useMemo(() => buildGroupSlots(report?.windows ?? []), [report]);
  const workBlocks = useMemo(() => report?.work.blocks ?? [], [report]);

  const rows = useMemo(() => {
    if (!data) return [];
    return data.groups.filter((g) => !hidden.current.has(g.key)).sort((a, b) => b.seconds - a.seconds);
    // `hidden` bir ref; değişince `hiddenRev` yeniden hesaplatır.
  }, [data, hiddenRev]);

  const totalSeconds = rows.reduce((a, g) => a + g.seconds, 0);

  async function settle(key: string, work: () => Promise<unknown>): Promise<boolean> {
    const startPeriod = periodKeyRef.current;
    hidden.current.set(key, false);
    setHoveredSlots([]);
    redraw((x) => x + 1);
    try {
      await work();
      if (periodKeyRef.current === startPeriod) hidden.current.set(key, true);
      notifyChanged();
      return true;
    } catch (e) {
      if (periodKeyRef.current === startPeriod) {
        hidden.current.delete(key);
        redraw((x) => x + 1);
      }
      toast(friendlyError(e), { tone: "error" });
      return false;
    }
  }

  function projectName(id: string) {
    return projects.find((p) => p.id === id)?.name ?? "proje";
  }

  const assignGroup = useCallback(
    async (g: UnassignedGroup, projectId: string, rule: [RuleField, string] | null): Promise<void> => {
      rememberRecent(projectId);
      await settle(g.key, () =>
        undoable(
          api.assignUnassigned(start, days, g.key, null, projectId, rule),
          rule ? `${g.label} → ${projectName(projectId)}, kural eklendi` : `${g.label} → ${projectName(projectId)}`,
        ),
      );
    },
    [start, days, projects],
  );

  async function ignore(key: string, label: string) {
    if (!(await settle(key, () => api.ignoreUnassigned(key, true)))) return;
    toast(`${label} listeden gizlendi`, {
      action: {
        label: "Geri al",
        run: () =>
          api.ignoreUnassigned(key, false).then(
            () => notifyChanged(),
            (e) => toast(friendlyError(e), { tone: "error" }),
          ),
      },
    });
  }

  // Klavye kısayolu: 1–3 en üstteki satırı ilgili projeye tek tuşla atar.
  const firstRow = rows[0] ?? null;
  const firstChoices = useMemo(
    () => (firstRow ? pickRowChoices(projects, firstRow.likelyProject, projectSeconds) : []),
    [firstRow, projects, projectSeconds],
  );
  const keyHandler = useRef<((e: KeyboardEvent) => void) | null>(null);
  keyHandler.current = (e) => {
    if (!firstRow || e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey) return;
    const el = e.target as HTMLElement | null;
    if (el?.closest("input, textarea, select, [contenteditable], [role=dialog], [role=listbox], [role=menu]")) return;
    const n = Number(e.key);
    if (n >= 1 && n <= firstChoices.length) {
      e.preventDefault();
      void assignGroup(firstRow, firstChoices[n - 1].id, null);
    }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyHandler.current?.(e);
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  return (
    <div className="w-full space-y-4 px-6 pt-1 pb-12">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {data && rows.length > 0 ? (
            <>
              <span>
                <b className="font-semibold text-foreground tabular">{rows.length} kalem</b> ·{" "}
                <b className="font-semibold text-foreground tabular">{formatDuration(totalSeconds)}</b> atanmamış
              </span>
              <span className="inline-flex items-center gap-1">
                <Zap className="size-3" /> bundan sonra otomatik yaz
              </span>
            </>
          ) : (
            <span>Atanmamış uygulama ve siteler</span>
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

      {!data && !error ? (
        <ReviewSkeleton />
      ) : data ? (
        <>
          {report && (
            <DayStrip
              days={days}
              totalSeconds={report.totalSeconds}
              unassignedSeconds={totalSeconds}
              projectBuckets={report.projects}
              blocks={workBlocks}
              tags={tagMap}
              highlightedSlots={hoveredSlots}
            />
          )}

          {projects.length === 0 ? (
            <div className="flex items-center gap-3 rounded-xl border border-dashed px-4 py-3 text-[13px]">
              <FolderKanban className="size-5 shrink-0 text-primary" />
              <p className="flex-1 text-muted-foreground">Süreyi atamak için önce bir proje ekle.</p>
              <Button size="sm" onClick={onOpenProjects}>
                Proje ekle
              </Button>
            </div>
          ) : rows.length > 0 ? (
            <ul className="divide-y rounded-2xl border bg-card shadow-xs">
              {rows.map((g, i) => {
                const slots = slotsForGroup(g, slotMap);
                const neighbor = findNeighborContext(slots, workBlocks, tagMap);
                return (
                  <ReviewRow
                    key={g.key}
                    group={g}
                    projects={projects}
                    projectSeconds={projectSeconds}
                    slots={slots}
                    neighbor={neighbor}
                    multiDay={days > 1}
                    first={i === 0}
                    onHover={setHoveredSlots}
                    onAssign={(p, rule) => assignGroup(g, p, rule)}
                    onIgnore={() => void ignore(g.key, g.label)}
                  />
                );
              })}
            </ul>
          ) : (
            <AllDone />
          )}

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
