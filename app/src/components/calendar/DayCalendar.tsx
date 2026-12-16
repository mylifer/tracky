import { useEffect, useMemo, useState } from "react";
import {
  AppWindow,
  CalendarDays,
  Check,
  ChevronDown,
  ChevronUp,
  FileSpreadsheet,
  MousePointer2,
  Shapes,
  Sparkles,
  Video,
} from "lucide-react";
import type { CalendarMeeting, EditScope, EntryView, IdleSpan, Segment, Tag, WindowSpan, WorkBlock } from "../../api";
import { formatDuration } from "../../api";
import { addDays, formatTime, fromWallMs } from "../../lib/dates";
import { UNCATEGORIZED, tagColor } from "../../lib/tags";
import { cn } from "../../lib/utils";
import {
  HOUR_PX,
  HOUR_MS,
  MIN,
  FULL_LABEL_PX,
  LABEL_MIN_PX,
  type ColorLens,
  hourRange,
  topFn,
  HourRail,
  Column,
  NowLine,
} from "./grid";
import { Block, IdleBlock } from "./Block";
import { DraftBlock } from "./DraftBlock";
import { PlanColumn, approveAll, usePlan } from "./PlanColumn";
import { planApplies, placeOverlapLanes } from "../../lib/plan";
import { DRAFT_STEPS, type DraftGroup, draftGroups } from "../../lib/draft";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { categoryBuckets } from "./buckets";
import { type SheetSpan, sheetItems, SheetColumn } from "./TimesheetLines";
import { attendanceLine, isSkipped } from "../../lib/attendance";
import { useWidth } from "../charts";
import { ITEM_LABEL_PX, laneCount, WindowItems } from "./WindowColumn";
import { itemLabel, placeItems, windowItems } from "./windowLanes";
import { AppIcon } from "../AppIcon";
import { snapTargets } from "./snap";

/** Tıklanan anı çevreleyen boşluk: 2 saate kadarsa tamamı, değilse tıklanan çeyrekten 1 saat. */
export function gapAround(
  t: number,
  spans: { start: string; end: string }[],
  dayStart: number,
): [number, number] | null {
  let prevEnd = dayStart;
  let nextStart = Math.min(+addDays(new Date(dayStart), 1), Date.now());
  for (const s of spans) {
    const a = +new Date(s.start);
    const b = +new Date(s.end);
    if (a <= t && t < b) return null;
    if (b <= t) prevEnd = Math.max(prevEnd, b);
    if (a > t) nextStart = Math.min(nextStart, a);
  }
  if (t >= nextStart) return null;
  let start = prevEnd;
  let end = nextStart;
  if (end - start > 2 * HOUR_MS) {
    start = Math.max(prevEnd, Math.floor(t / (15 * MIN)) * 15 * MIN);
    end = Math.min(nextStart, start + HOUR_MS);
  }
  return end - start >= 5 * MIN ? [start, end] : null;
}

/** Eklenmek üzere seçilen aralık: kesik çizgili hayalet blok. */
export function Preview({ range, top }: { range?: [number, number] | null; top: (t: number) => number }) {
  if (!range) return null;
  const t = top(range[0]);
  return (
    <span
      className="pointer-events-none absolute inset-x-0.5 z-10 grid place-items-center rounded-[5px] border-2 border-dashed border-primary/60 bg-primary/10 text-[11px] font-medium text-primary"
      style={{ top: t, height: Math.max(14, top(range[1]) - t - 2) }}
    >
      {formatTime(new Date(range[0]))} – {formatTime(new Date(range[1]))}
    </span>
  );
}

function blockGeometry(b: { start: string; end: string }, top: (t: number) => number) {
  const t = top(+new Date(b.start));
  return { top: t, height: Math.max(3, top(+new Date(b.end)) - t - 2) };
}

/** Takvimin dilimi: bloklar en az bu süre kadar yüksek çizilir ki rahat tıklansın. */
const SLOT_MS = 15 * MIN;
/** Bundan kısa oturum ve boşta süre takvimde boş kalır (dilimin üçte biri). */
const SHOW_MIN_MS = SLOT_MS / 3;

type SessionItem = { start: string; end: string; ms: number } & (
  | { block: WorkBlock; group?: undefined; idle?: undefined; away: IdleSpan[] }
  | { group: DraftGroup; block?: undefined; idle?: undefined; away: IdleSpan[] }
  | { idle: IdleSpan; block?: undefined; group?: undefined; away?: undefined }
);

/**
 * Boşta aralıkların blokların dışında kalan parçaları. Aynı projenin oturumları arasındaki kısa
 * boşta süre bloğa katılır (o projenin sayılır); blokla üst üste ayrıca çizilmez.
 */
function idleOutsideBlocks(idle: IdleSpan[], blocks: { start: string; end: string }[]): IdleSpan[] {
  const covers = blocks.map((b) => [+new Date(b.start), +new Date(b.end)] as const);
  return idle.flatMap((s) => {
    let parts: [number, number][] = [[+new Date(s.start), +new Date(s.end)]];
    for (const [a, b] of covers) {
      parts = parts.flatMap(([x, y]): [number, number][] =>
        b <= x || a >= y
          ? [[x, y]]
          : (
              [
                [x, a],
                [b, y],
              ] as [number, number][]
            ).filter(([p, q]) => q > p),
      );
    }
    const iso = (t: number) => new Date(t).toISOString();
    return parts.map(([x, y]) =>
      x === +new Date(s.start) && y === +new Date(s.end) ? s : { start: iso(x), end: iso(y) },
    );
  });
}

/** Boşta aralıkların bloğun içine düşen parçaları (blokta silik taralı şerit olarak çizilir). */
function idleWithin(b: { start: string; end: string }, idle: IdleSpan[]): IdleSpan[] {
  const [a, z] = [+new Date(b.start), +new Date(b.end)];
  return idle.flatMap((s) => {
    const [x, y] = [Math.max(a, +new Date(s.start)), Math.min(z, +new Date(s.end))];
    return y > x ? [{ start: new Date(x).toISOString(), end: new Date(y).toISOString() }] : [];
  });
}

/**
 * Oturumlar sütununun yerleşimi: kısa (anlamsız) bloklar gösterilmez; kalanlar en az bir
 * dilim yüksekliğinde, ama bir sonrakinin üstüne binmeden çizilir. Boşta süre blokların
 * dışında kalan kısmıyla ayrı, içinde kalan kısmıyla bloğun içinde (`away`) çizilir. `groups`:
 * tek kutu olarak çizilecek taslaklar (blokları `blocks`'ta yer almaz).
 */
export function placeSessions(
  blocks: WorkBlock[],
  idle: IdleSpan[],
  top: (t: number) => number,
  hourPx: number,
  groups: DraftGroup[] = [],
): (SessionItem & { top: number; height: number })[] {
  const items: SessionItem[] = [
    ...blocks.map((b) => ({
      start: b.start,
      end: b.end,
      ms: b.activeSeconds * 1000,
      block: b,
      away: idleWithin(b, idle),
    })),
    ...groups.map((g) => ({
      start: g.start,
      end: g.end,
      ms: g.activeSeconds * 1000,
      group: g,
      away: idleWithin(g, idle),
    })),
    ...idleOutsideBlocks(idle, [...blocks, ...groups]).map((s) => ({
      start: s.start,
      end: s.end,
      ms: +new Date(s.end) - +new Date(s.start),
      idle: s,
    })),
  ];
  const shown = items.filter((i) => i.ms >= SHOW_MIN_MS).sort((a, b) => +new Date(a.start) - +new Date(b.start));
  const minHeight = (SLOT_MS / HOUR_MS) * hourPx - 2;
  return shown.map((item, k) => {
    const g = blockGeometry(item, top);
    const next = shown[k + 1];
    const room = next ? top(+new Date(next.start)) - g.top - 2 : Infinity;
    return { ...item, top: g.top, height: Math.max(g.height, Math.min(minHeight, room)) };
  });
}

/**
 * Gün takvimi: Oturumlar · Zaman çizelgesi satırları (çizelge kuruluysa) · Toplantılar (takvim
 * bağlıysa) · Pencereler (ayrıntı: her pencere ve görüşme kendi saatinde) · Kategori şeridi.
 */
export function DayCalendar({
  from,
  blocks,
  idle = [],
  segments,
  windows,
  tags,
  meetings = null,
  entries = null,
  onMeeting,
  onEmpty,
  onRange,
  preview,
  hourPx = HOUR_PX,
  lens = "category",
  sheet = [],
  draft = 0,
  onDraft,
}: {
  from: Date;
  blocks: WorkBlock[];
  /** Bilgisayardan uzakta geçen, atanmamış süre. */
  idle?: IdleSpan[];
  segments: Segment[];
  /** Pencere aralıkları: Pencereler sütunu ve bloğa tıklayınca hangi pencerelerde zaman geçtiği. */
  windows?: WindowSpan[];
  tags: Map<string, Tag>;
  /** Takvim toplantıları; `null`: takvim bağlı değil (sütun gösterilmez). */
  meetings?: CalendarMeeting[] | null;
  /** Günün zaman çizelgesi satırları (bütün çizelgeler); `null`: çizelge yok (sütun gösterilmez). */
  entries?: EntryView[] | null;
  /** Toplantıya tıklanınca (projeye atama menüsü) ve tıklanan nokta. */
  onMeeting?: (m: CalendarMeeting, x: number, y: number) => void;
  onEmpty?: (start: number, end: number) => void;
  /**
   * Sürükleyerek seçilen aralık (zaman damgası) ve bırakılan nokta; Pencereler sütunundan
   * seçilince düzenleme yalnızca o pencereye uygulanır (`scope`).
   */
  onRange?: (start: number, end: number, x: number, y: number, scope?: EditScope & { label: string }) => void;
  preview?: [number, number] | null;
  /** Bir saatin yüksekliği (yakınlaştırma). */
  hourPx?: number;
  /** Bloklar kategori ya da proje renginde. */
  lens?: ColorLens;
  /** Zaman çizelgesi satırlarının aralıkları: çizelge merceğinde blokların başlığı ve rengi. */
  sheet?: SheetSpan[];
  /** Taslak eşiği (dk): kısa araya girmeler ve molalar tek kutuda; 0: her blok ayrı. */
  draft?: number;
  onDraft?: (minutes: number) => void;
}) {
  // Gün planı 1 Kasım'dan itibaren yalnızca Plan; önceki günler eski Oturumlar görünümünde,
  // hiçbir şeyleri değişmez (docs/gun-plani.md kural 10).
  const planHere = planApplies(from);
  const plan = usePlan(from, windows ?? [], meetings, planHere);
  // Taslaklar; "Parçaları aç" denenler (başlangıçlarıyla) bloklarıyla çizilir.
  const groups = useMemo(() => draftGroups(blocks, draft), [blocks, draft]);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [hoverRange, setHoverRange] = useState<[number, number] | null>(null);
  useEffect(() => {
    setExpanded(new Set());
    setHoverRange(null);
  }, [from, draft]);
  const [hint, hintSeen] = useDragHint();
  const collapsed = groups.filter((g) => g.blocks.length > 1 && !expanded.has(g.start));
  const loose = collapsed.length
    ? groups.flatMap((g) => (g.blocks.length > 1 && !expanded.has(g.start) ? [] : g.blocks))
    : blocks;
  // Gece yarısını aşan toplantılar güne kırpılır: ızgaranın dışına taşmasınlar, saat
  // aralığı da günün içindeki kısmına göre genişlesin.
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const meetingSpans = useMemo(() => {
    const dayStart = +from;
    const dayEnd = +new Date(from.getFullYear(), from.getMonth(), from.getDate() + 1);
    const spans = (meetings ?? []).flatMap((m) => {
      const start = Math.max(+new Date(m.start), dayStart);
      const end = Math.min(+new Date(m.end), dayEnd);
      return end > start ? [{ m, start, end }] : [];
    });
    return placeOverlapLanes(spans).map(({ item: { m, start, end }, lane, lanes }) => ({
      m,
      lane,
      lanes,
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
    }));
  }, [meetings, from]);
  const sheetPlaced = useMemo(() => (entries ? sheetItems(entries, blocks, from) : null), [entries, blocks, from]);
  const [showEarly, setShowEarly] = useState(false);
  const [showLate, setShowLate] = useState(false);
  const dayKey = +from;
  useEffect(() => {
    setShowEarly(false);
    setShowLate(false);
  }, [dayKey]);

  const autoRange = useMemo(() => {
    const sheetSpans = (sheetPlaced?.items ?? []).map((l) => ({
      start: new Date(l.start).toISOString(),
      end: new Date(l.end).toISOString(),
    }));
    const planSpans = planHere
      ? [...(plan.confirmed ?? []), ...plan.drafts].map((b) => ({
          start: new Date(b.start).toISOString(),
          end: new Date(b.end).toISOString(),
        }))
      : [];
    return hourRange(
      from,
      [...blocks, ...idle, ...segments, ...(windows ?? []), ...meetingSpans, ...sheetSpans, ...planSpans],
      hourPx,
    );
  }, [from, blocks, idle, segments, windows, meetingSpans, sheetPlaced, planHere, plan.confirmed, plan.drafts, hourPx]);
  const range = useMemo(
    () => ({
      ...autoRange,
      first: showEarly ? 0 : autoRange.first,
      last: showLate ? 24 : autoRange.last,
    }),
    [autoRange, showEarly, showLate],
  );
  const top = topFn(+from, range);
  const snaps = useMemo(
    () => snapTargets(meetings ?? [], windows ?? [], +from, +addDays(from, 1)),
    [meetings, windows, from],
  );
  const items = useMemo(() => windowItems(windows ?? [], +from, +addDays(from, 1)), [windows, from]);
  const [detailRef, detailWidth] = useWidth<HTMLDivElement>();
  const lanes = laneCount(detailWidth);
  const { placed, hidden, hiddenItems } = useMemo(
    () => placeItems(items, topFn(+from, range), lanes, ITEM_LABEL_PX),
    [items, from, range, lanes],
  );
  // 5 dk'lık dilim ancak rahat tıklanacak kadar yüksekse; yoksa 15 dk.
  const step = range.px >= 240 ? 5 : 15;
  const buckets = useMemo(() => categoryBuckets(segments, +from, step), [segments, from, step]);
  const showMeetings = meetings !== null;
  const showSheet = sheetPlaced !== null;
  // Sütunlar: saatler, oturumlar, [çizelge], [toplantılar], pencereler, kategori şeridi.
  // Bloklar az ve büyük (molada bölünür): yerin çoğu pencerelerin şeritlerine; çizelge satırları
  // bloklarla aynı genişlikte (açıklama okunsun).
  const columns = [
    "40px",
    "minmax(0,0.8fr)",
    ...(showSheet ? ["minmax(0,0.8fr)"] : []),
    ...(showMeetings ? ["minmax(0,0.6fr)"] : []),
    "minmax(0,2.4fr)",
    "14px",
  ];
  const grid = { gridTemplateColumns: columns.join(" ") };
  const strip = columns.length;
  const detail = strip - 1;

  return (
    <div data-sheet-root>
      {hint && onRange && blocks.length > 0 && (
        <div className="mb-2 flex items-center gap-2 rounded-md border border-dashed px-2.5 py-1.5 text-xs text-muted-foreground">
          <MousePointer2 className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">
            Bu sütunda yukarıdan aşağı sürükle: seçtiğin aralığın tamamı tek seferde bir projeye atanır.
          </span>
          <button
            type="button"
            className="shrink-0 rounded px-1.5 py-0.5 font-medium text-foreground hover:bg-accent"
            onClick={hintSeen}
          >
            Anladım
          </button>
        </div>
      )}
      <div className="sticky top-(--cal-head) z-20 bg-card pb-2">
        {planHere && (plan.drafts.length > 0 || plan.canUndoSuggestions || plan.hasStoredSuggestions) && (
          <div className="card-enter mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/25 bg-primary/8 px-3 py-1.5 text-xs">
            <div className="flex min-w-0 items-center gap-2">
              <span className="size-2 shrink-0 rounded-full bg-primary" aria-hidden />
              <span className="truncate font-medium text-foreground">
                {plan.drafts.length > 0
                  ? plan.hasStoredSuggestions
                    ? `${plan.drafts.length} öneri onay bekliyor`
                    : `${plan.drafts.length} toplantı önerisi onay bekliyor`
                  : "Öneriler güncellendi"}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {(plan.canUndoSuggestions || plan.hasStoredSuggestions) && (
                <button
                  type="button"
                  className="rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  title={
                    plan.canUndoSuggestions
                      ? "Bilgisayar kaydından hazırlanan önerileri geri al"
                      : "Bilgisayar kaydından hazırlanan önerileri temizle"
                  }
                  onClick={plan.clearSuggestions}
                >
                  {plan.canUndoSuggestions ? "Geri al" : "Temizle"}
                </button>
              )}
              {plan.drafts.length > 0 && (
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground shadow-2xs transition-opacity hover:opacity-90"
                  title="Kesik çizgili önerilerin hepsi onaylı blok olur ve zaman çizelgesine gider"
                  onClick={() => {
                    const { next, meetings: approvedMeetings, approved, skipped } = approveAll(plan);
                    if (approved === 0) return;
                    const msg =
                      skipped > 0
                        ? `${approved} öneri onaylandı (${skipped} çakışan öneri açıkta bırakıldı)`
                        : `${approved} öneri onaylandı`;
                    void plan.save(next, msg, approvedMeetings);
                  }}
                >
                  <Check className="size-3" aria-hidden />
                  <span>Tümünü onayla ({plan.drafts.length})</span>
                </button>
              )}
            </div>
          </div>
        )}
        <div className="grid items-center gap-x-2 text-[11px] font-medium text-muted-foreground" style={grid}>
          <span />
          <span className="flex min-w-0 items-center justify-between gap-1 overflow-hidden">
            <span className={cn("truncate", planHere && "font-semibold text-foreground")}>
              {planHere ? "Plan" : "Oturumlar"}
            </span>
            {onDraft && !planHere && <DraftMenu value={draft} onChange={onDraft} />}
            {planHere && plan.confirmed && (
              <button
                type="button"
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background/70 px-2 py-0.5 text-[11px] font-medium text-foreground shadow-2xs transition-colors hover:bg-accent disabled:opacity-50"
                title="Bilgisayar kaydından öneri hazırla: geçmişte onayladığın bloklardan öğrenir (bilgisayarında çalışır, internete bağlanmaz)"
                disabled={plan.suggesting}
                onClick={() => void plan.suggest()}
              >
                <Sparkles className="size-3 text-primary" aria-hidden />
                <span>{plan.suggesting ? "Öneriliyor…" : "Öner"}</span>
              </button>
            )}
            {!planHere && expanded.size > 0 && (
              <button
                type="button"
                className="shrink-0 rounded px-1 text-primary hover:bg-accent"
                title="Açılan parçaları yeniden taslakta topla"
                onClick={() => setExpanded(new Set())}
              >
                Topla
              </button>
            )}
          </span>
          {showSheet && (
            <span
              className="flex min-w-0 items-center gap-1 overflow-hidden"
              title="Her satır yazıldığı aralıkta: başlangıç saatinden yazılan saat kadar. Kesikli: gönderilmemiş blok"
            >
              <FileSpreadsheet className="size-3 shrink-0" />
              <span className="truncate">Zaman çizelgesi</span>
            </span>
          )}
          {showMeetings && <span className="min-w-0 truncate">Toplantılar</span>}
          <span
            className="flex min-w-0 items-center gap-1 overflow-hidden"
            title={
              hidden > 0
                ? `Sığmayan ${hidden} kısa pencere gizli: yakınlaştırınca ya da pencere genişleyince görünür`
                : "Her pencere başladığı saatte, gerçekten geçen süresiyle"
            }
          >
            <AppWindow className="size-3 shrink-0" />
            <span className="truncate">Pencereler</span>
            {hidden > 0 && (
              <Popover open={hiddenOpen} onOpenChange={setHiddenOpen}>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    className="shrink-0 rounded px-1 font-normal text-muted-foreground/80 underline-offset-2 hover:bg-accent hover:text-foreground hover:underline"
                  >
                    · {hidden} gizli
                  </button>
                </PopoverTrigger>
                <PopoverContent align="end" className="max-h-72 w-72 overflow-y-auto p-1.5">
                  <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                    Şeritlere sığmayan pencereler ({hidden})
                  </div>
                  <ul className="space-y-0.5">
                    {hiddenItems.map((p) => {
                      const label = itemLabel(p);
                      const time = `${formatTime(new Date(p.start))}–${formatTime(new Date(p.end))}`;
                      return (
                        <li key={p.key}>
                          <button
                            type="button"
                            disabled={!onRange}
                            onClick={(e) => {
                              if (!onRange) return;
                              const rect = e.currentTarget.getBoundingClientRect();
                              const x = e.detail === 0 ? rect.left + rect.width / 2 : e.clientX;
                              const y = e.detail === 0 ? rect.top + rect.height / 2 : e.clientY;
                              setHiddenOpen(false);
                              onRange(p.start, p.end, x, y, {
                                appIds: [p.appId],
                                titles: [p.title],
                                label: `${p.appName} · ${label}`,
                              });
                            }}
                            className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-accent disabled:cursor-default"
                            title={`${p.appName} · ${time}`}
                          >
                            <AppIcon appId={p.appId} name={p.appName} size={14} />
                            <span className="min-w-0 flex-1 truncate">{label}</span>
                            <span className="shrink-0 text-[10px] text-muted-foreground tabular">
                              {formatTime(new Date(p.start))}
                            </span>
                            <span className="shrink-0 text-[11px] font-medium text-muted-foreground tabular">
                              {formatDuration(p.ms / 1000)}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </PopoverContent>
              </Popover>
            )}
          </span>
          <span title="Kategori: her aralıkta en çok süren">
            <Shapes className="size-3" />
          </span>
        </div>
      </div>
      {autoRange.first > 0 && (
        <button
          type="button"
          onClick={() => setShowEarly((v) => !v)}
          className="mb-1 flex w-full items-center justify-center gap-1 rounded-md border border-dashed border-border/70 py-1 text-[11px] text-muted-foreground transition-colors hover:border-border hover:bg-accent/50 hover:text-foreground tabular"
        >
          {showEarly ? <ChevronDown className="size-3" /> : <ChevronUp className="size-3" />}
          <span>
            {showEarly
              ? `00:00 – ${String(autoRange.first).padStart(2, "0")}:00 saatlerini gizle`
              : `00:00 – ${String(autoRange.first).padStart(2, "0")}:00 saatlerini göster`}
          </span>
        </button>
      )}
      <div className="grid gap-x-2 pt-1.5" style={grid}>
        <div className="col-start-1 row-start-1">
          <HourRail range={range} />
        </div>
        {planHere ? (
          <PlanColumn
            range={range}
            top={top}
            windows={windows ?? []}
            tags={tags}
            plan={plan}
            className="col-start-2 row-start-1"
            onDrag={hintSeen}
          >
            <Preview range={preview ?? hoverRange} top={top} />
            <NowLine day={from} range={range} />
          </PlanColumn>
        ) : (
          <Column
            range={range}
            className="col-start-2 row-start-1"
            onEmpty={
              onEmpty &&
              ((offset) => {
                const gap = gapAround(fromWallMs(offset, +from), segments, +from);
                if (gap) onEmpty(...gap);
              })
            }
            onRange={
              onRange &&
              ((a, b, x, y) => {
                hintSeen();
                onRange(fromWallMs(a, +from), fromWallMs(b, +from), x, y);
              })
            }
          >
            {placeSessions(loose, idle, top, range.px, collapsed).map(
              ({ block, group, idle: span, away, top: t, height }) =>
                span ? (
                  <IdleBlock key={`idle-${span.start}`} span={span} onSelect={onRange} top={t} height={height} />
                ) : group ? (
                  <DraftBlock
                    key={`draft-${group.start}`}
                    g={group}
                    away={away}
                    tags={tags}
                    lens={lens}
                    sheet={sheet}
                    windows={windows}
                    meetings={meetings ?? undefined}
                    top={t}
                    height={height}
                    hourPx={range.px}
                    dayStart={+from}
                    onRange={onRange}
                    onExpand={() => setExpanded((s) => new Set(s).add(group.start))}
                  />
                ) : (
                  <Block
                    key={block.start}
                    b={block}
                    away={away}
                    tags={tags}
                    lens={lens}
                    sheet={sheet}
                    windows={windows}
                    meetings={meetings ?? undefined}
                    snaps={snaps}
                    top={t}
                    height={height}
                    hourPx={range.px}
                    dayStart={+from}
                  />
                ),
            )}
            <Preview range={preview ?? hoverRange} top={top} />
            <NowLine day={from} range={range} />
          </Column>
        )}
        {sheetPlaced && (
          <Column range={range} className="col-start-3 row-start-1">
            <SheetColumn items={sheetPlaced.items} lanes={sheetPlaced.lanes} tags={tags} top={top} />
            <NowLine day={from} range={range} />
          </Column>
        )}
        {showMeetings && (
          <Column range={range} className={cn("row-start-1", showSheet ? "col-start-4" : "col-start-3")}>
            {meetingSpans.map(({ m, lane, lanes, ...span }, i) => (
              <MeetingBlock
                key={`${m.uid}-${m.start}-${i}`}
                m={m}
                lane={lane}
                lanes={lanes}
                project={m.projectId ? tags.get(m.projectId) : undefined}
                onClick={onMeeting}
                {...blockGeometry(span, top)}
              />
            ))}
            <NowLine day={from} range={range} />
          </Column>
        )}
        <div ref={detailRef} className="row-start-1 min-w-0" style={{ gridColumnStart: detail }}>
          <Column range={range}>
            <WindowItems
              placed={placed}
              lanes={lanes}
              tags={tags}
              lens={lens}
              top={top}
              onSelect={onRange}
              onHover={setHoverRange}
            />
            <NowLine day={from} range={range} />
          </Column>
        </div>
        <div
          className="relative row-start-1"
          style={{ gridColumnStart: strip, height: (range.last - range.first) * range.px }}
        >
          {buckets.map((b) => {
            const t = top(b.start);
            const tag = b.categoryId ? tags.get(b.categoryId) : undefined;
            const tip = [
              `${formatTime(new Date(b.start))}–${formatTime(new Date(b.end))}`,
              ...b.shares.map(
                (c) => `${(c.id ? tags.get(c.id)?.name : null) ?? UNCATEGORIZED} %${Math.round(c.share * 100)}`,
              ),
            ].join("\n");
            return (
              <button
                key={b.start}
                type="button"
                disabled={!onRange}
                className="absolute inset-x-0 rounded-[2px] enabled:cursor-pointer enabled:hover:brightness-90 dark:enabled:hover:brightness-125"
                style={{
                  top: t,
                  height: Math.max(2, top(b.end) - t - 1),
                  background: tagColor(tag),
                  // Aralığın az kısmı takip edildiyse soluk.
                  opacity: 0.35 + 0.65 * b.coverage,
                }}
                title={onRange ? `${tip}\nTıkla: kategoriye ya da projeye ata` : tip}
                aria-label={tip}
                onClick={(e) => onRange?.(b.start, b.end, e.clientX, e.clientY)}
              />
            );
          })}
        </div>
      </div>
      {autoRange.last < 24 && (
        <button
          type="button"
          onClick={() => setShowLate((v) => !v)}
          className="mt-2 flex w-full items-center justify-center gap-1 rounded-md border border-dashed border-border/70 py-1 text-[11px] text-muted-foreground transition-colors hover:border-border hover:bg-accent/50 hover:text-foreground tabular"
        >
          {showLate ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
          <span>
            {showLate
              ? `${String(autoRange.last).padStart(2, "0")}:00 – 24:00 saatlerini gizle`
              : `${String(autoRange.last).padStart(2, "0")}:00 – 24:00 saatlerini göster`}
          </span>
        </button>
      )}
    </div>
  );
}

const DRAG_HINT_KEY = "kum.hint.dragAssign";

/** Sürükleyerek atama ipucu: "Anladım" denene ya da ilk sürüklemeye dek (bu cihazda). */
function useDragHint(): [boolean, () => void] {
  const [show, setShow] = useState(() => {
    try {
      return localStorage.getItem(DRAG_HINT_KEY) !== "1";
    } catch {
      return false;
    }
  });
  return [
    show,
    () => {
      setShow(false);
      try {
        localStorage.setItem(DRAG_HINT_KEY, "1");
      } catch {
        /* depolama kapalıysa yalnızca bu oturumda */
      }
    },
  ];
}

/** Oturumlar başlığında taslak eşiği: kısa araya girmelerin ne zaman ayrı blok sayılacağı. */
function DraftMenu({ value, onChange }: { value: number; onChange: (minutes: number) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex shrink-0 items-center gap-0.5 rounded px-1 font-normal text-muted-foreground/80 hover:bg-accent hover:text-foreground"
          title="Taslak: kısa araya girmeler ve molalar tek blokta görünür (bloklar ve zaman çizelgesi değişmez)"
          aria-label={value > 0 ? `Taslak eşiği: ${value} dk` : "Taslak eşiği: ayrıntılı"}
        >
          {value > 0 ? `${value} dk` : "Ayrıntılı"}
          <ChevronDown className="size-3" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-1.5">
        <p className="px-2 pt-1 pb-1.5 text-xs text-muted-foreground">
          Bundan kısa araya girmeler ve molalar ayrı blok sayılmaz.
        </p>
        {DRAFT_STEPS.map((m) => (
          <button
            key={m}
            type="button"
            className={cn(
              "flex w-full items-center justify-between rounded px-2 py-1.5 text-left text-xs hover:bg-accent",
              m === value && "font-semibold",
            )}
            onClick={() => {
              onChange(m);
              setOpen(false);
            }}
          >
            <span>{m === 0 ? "Ayrıntılı: her blok ayrı" : `${m} dakika`}</span>
            {m === value && <span aria-hidden>✓</span>}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}

/** Takvim toplantısı; projesi varsa proje renginde. Tıklayınca projeye atama menüsü. */
function MeetingBlock({
  m,
  lane = 0,
  lanes = 1,
  project,
  top,
  height,
  onClick,
}: {
  m: CalendarMeeting;
  lane?: number;
  lanes?: number;
  project?: Tag;
  top: number;
  height: number;
  onClick?: (m: CalendarMeeting, x: number, y: number) => void;
}) {
  const a = new Date(m.start);
  const b = new Date(m.end);
  const time = `${formatTime(a)}–${formatTime(b)}`;
  const tip = [
    m.subject || "(konusuz)",
    `${time} · ${formatDuration((+b - +a) / 1000)}`,
    m.location,
    project && `Proje: ${project.name}`,
    project && attendanceLine(m, m.attendance),
    m.agenda && `\n${m.agenda}`,
  ]
    .filter(Boolean)
    .join("\n");
  const Icon = m.online ? Video : CalendarDays;
  const color = project ? tagColor(project) : undefined;
  const lanePos =
    lanes > 1
      ? {
          left: `calc(${(lane / lanes) * 100}% + 2px)`,
          width: `calc(${100 / lanes}% - 4px)`,
        }
      : undefined;
  return (
    <button
      type="button"
      disabled={!onClick}
      className={cn(
        "absolute overflow-hidden rounded-[5px] border px-1.5 text-left enabled:cursor-pointer",
        lanes <= 1 && "inset-x-0.5",
        project
          ? "border-l-[3px] text-foreground enabled:hover:brightness-95 dark:enabled:hover:brightness-125"
          : "border-dashed border-primary/50 bg-primary/8 text-primary enabled:hover:bg-primary/15",
        (m.ignored || (project && isSkipped(m.attendance))) && "opacity-50",
      )}
      style={
        color
          ? {
              top,
              height,
              ...lanePos,
              borderColor: `color-mix(in srgb, ${color} 45%, transparent)`,
              borderLeftColor: color,
              background: `color-mix(in srgb, ${color} 14%, var(--card))`,
            }
          : { top, height, ...lanePos }
      }
      title={onClick ? `${tip}\nTıkla: projeye ata ya da kayıt ekle` : tip}
      aria-label={tip}
      onClick={(e) => {
        // Klavyeyle basılınca imleç konumu yok: menü bloğun yanında açılır.
        const r = e.currentTarget.getBoundingClientRect();
        const [x, y] = e.detail === 0 ? [r.right, r.top] : [e.clientX, e.clientY];
        onClick?.(m, x, y);
      }}
    >
      {height >= LABEL_MIN_PX && (
        <span className={cn("flex h-full flex-col", height >= FULL_LABEL_PX ? "py-1" : "justify-center")}>
          <span className="flex items-center gap-1">
            <Icon className="size-3 shrink-0" style={color ? { color } : undefined} />
            <span
              className={cn(
                "truncate text-[11px] leading-tight font-semibold",
                project && isSkipped(m.attendance) && "line-through",
              )}
            >
              {m.subject || "(konusuz)"}
            </span>
          </span>
          {height >= FULL_LABEL_PX && (
            <span
              className={cn(
                "truncate text-[10px] leading-tight tabular",
                project ? "text-muted-foreground" : "text-primary/75",
              )}
            >
              {project ? `${project.name} · ${time}` : time}
              {m.location && ` · ${m.location}`}
            </span>
          )}
        </span>
      )}
    </button>
  );
}
