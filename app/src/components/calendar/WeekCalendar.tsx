import { useMemo } from "react";
import type { CalendarMeeting, EntryView, IdleSpan, Tag, WindowSpan, WorkBlock } from "../../api";
import { formatDuration } from "../../api";
import { addDays, fromWallMs, isoDate, today } from "../../lib/dates";
import { cn } from "../../lib/utils";
import { HOUR_PX, type ColorLens, hourRange, topFn, HourRail, Column, NowLine } from "./grid";
import { Block, IdleBlock } from "./Block";
import { gapAround, Preview, placeSessions } from "./DayCalendar";
import { type SheetSpan, SHEET_STRIP_PX, sheetItems, SheetStrip } from "./TimesheetLines";
import { snapTargets } from "./snap";

/**
 * Hafta takvimi: her gün bir sütun, bloklar kategori (ya da proje) renginde. Çizelge kuruluysa
 * her günün yanında zaman çizelgesi şeridi (satırlar yazıldıkları aralıkta, saatleriyle).
 */
export function WeekCalendar({
  from,
  blocks,
  idle = [],
  dayTotals,
  windows,
  tags,
  onSelectDay,
  onEmpty,
  onRange,
  preview,
  hourPx = HOUR_PX,
  lens = "category",
  sheet = [],
  entries = null,
  dayStatus,
  meetings = null,
}: {
  from: Date;
  blocks: WorkBlock[];
  idle?: IdleSpan[];
  dayTotals: number[];
  windows?: WindowSpan[];
  tags: Map<string, Tag>;
  onSelectDay: (iso: string) => void;
  onEmpty?: (start: number, end: number) => void;
  onRange?: (start: number, end: number, x: number, y: number) => void;
  preview?: [number, number] | null;
  hourPx?: number;
  lens?: ColorLens;
  /** Zaman çizelgesi satırlarının aralıkları: çizelge merceğinde blokların başlığı ve rengi. */
  sheet?: SheetSpan[];
  /** Haftanın zaman çizelgesi satırları (bütün çizelgeler); `null`: çizelge yok (şerit gösterilmez). */
  entries?: EntryView[] | null;
  /** Günlük eksik/uyumsuz satır sayıları (ISO tarih -> { stale, pending }). */
  dayStatus?: Map<string, { stale: number; pending: number }>;
  /** Haftanın takvim toplantıları: gösterilmez, blok kenarı sürüklenirken sınırlarına yapışır. */
  meetings?: CalendarMeeting[] | null;
}) {
  const sheetDays = useMemo(
    () => (entries ? Array.from({ length: 7 }, (_, i) => sheetItems(entries, blocks, addDays(from, i))) : null),
    [entries, blocks, from],
  );
  const range = useMemo(() => {
    const sheetSpans = (sheetDays ?? []).flatMap((d) =>
      d.items.map((l) => ({ start: new Date(l.start).toISOString(), end: new Date(l.end).toISOString() })),
    );
    return hourRange(from, [...blocks, ...idle, ...sheetSpans], hourPx, 7);
  }, [from, blocks, idle, sheetDays, hourPx]);
  const days = Array.from({ length: 7 }, (_, i) => addDays(from, i));
  const snapDays = useMemo(
    () =>
      Array.from({ length: 7 }, (_, i) =>
        snapTargets(meetings ?? [], windows ?? [], +addDays(from, i), +addDays(from, i + 1)),
      ),
    [meetings, windows, from],
  );
  const weekday = new Intl.DateTimeFormat("tr-TR", { weekday: "short" });
  const grid = "grid grid-cols-[40px_repeat(7,minmax(0,1fr))] gap-x-1";
  const now = today();

  return (
    <div data-sheet-root>
      <div className={cn(grid, "sticky top-(--cal-head) z-20 bg-card pb-2")}>
        <span />
        {days.map((d, i) => {
          const isToday = +d === +now;
          const iso = isoDate(d);
          const st = dayStatus?.get(iso);
          const statusTip = st
            ? [
                st.stale > 0 ? `${st.stale} uyumsuz satır` : "",
                st.pending > 0 ? `${st.pending} aktarılmamış satır` : "",
              ]
                .filter(Boolean)
                .join(" · ")
            : undefined;
          return (
            <button
              key={i}
              onClick={() => onSelectDay(iso)}
              title={statusTip}
              className="flex flex-col items-center gap-0.5 rounded-md py-1 transition-colors hover:bg-accent"
            >
              <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
                {weekday.format(d)}
                <span
                  className={cn(
                    "inline-grid size-5 place-items-center rounded-full font-semibold tabular",
                    isToday ? "bg-primary text-primary-foreground" : "text-foreground",
                  )}
                >
                  {d.getDate()}
                </span>
                {st && (
                  <i
                    className={cn("size-1.5 rounded-full", st.stale > 0 ? "bg-amber-500" : "bg-sky-500")}
                    aria-label={statusTip}
                  />
                )}
              </span>
              <span className="text-[11px] font-medium tabular">
                {dayTotals[i] ? formatDuration(dayTotals[i]) : "—"}
              </span>
            </button>
          );
        })}
      </div>
      <div className={cn(grid, "pt-1.5")}>
        <HourRail range={range} />
        {days.map((d, i) => {
          const dayStart = +d;
          const dayEnd = +addDays(d, 1);
          const top = topFn(dayStart, range);
          const placed = sheetDays?.[i];
          const column = (
            <Column
              key={i}
              range={range}
              className={cn(placed ? "min-w-0 flex-1" : +d === +now && "bg-primary/[0.04]")}
              onEmpty={
                onEmpty &&
                ((offset) => {
                  const gap = gapAround(fromWallMs(offset, dayStart), blocks, dayStart);
                  if (gap) onEmpty(...gap);
                })
              }
              onRange={onRange && ((a, b, x, y) => onRange(fromWallMs(a, dayStart), fromWallMs(b, dayStart), x, y))}
            >
              {placeSessions(
                blocks.flatMap((b) => {
                  const s = Math.max(+new Date(b.start), dayStart);
                  const e = Math.min(+new Date(b.end), dayEnd);
                  if (e <= s) return [];
                  return s === +new Date(b.start) && e === +new Date(b.end)
                    ? [b]
                    : [{ ...b, start: new Date(s).toISOString(), end: new Date(e).toISOString() }];
                }),
                idle.flatMap((sp) => {
                  const s = Math.max(+new Date(sp.start), dayStart);
                  const e = Math.min(+new Date(sp.end), dayEnd);
                  if (e <= s) return [];
                  return s === +new Date(sp.start) && e === +new Date(sp.end)
                    ? [sp]
                    : [{ ...sp, start: new Date(s).toISOString(), end: new Date(e).toISOString() }];
                }),
                top,
                range.px,
              ).map(({ block, idle: span, away, top: t, height }) =>
                span ? (
                  <IdleBlock key={`idle-${span.start}`} span={span} onSelect={onRange} top={t} height={height} />
                ) : block ? (
                  <Block
                    key={block.start}
                    b={block}
                    away={away}
                    tags={tags}
                    narrow
                    lens={lens}
                    sheet={sheet}
                    windows={windows}
                    meetings={meetings ?? undefined}
                    snaps={snapDays[i]}
                    top={t}
                    height={height}
                    hourPx={range.px}
                    dayStart={dayStart}
                  />
                ) : null,
              )}
              <Preview range={preview && preview[0] >= dayStart && preview[0] < dayEnd ? preview : null} top={top} />
              <NowLine day={d} range={range} />
            </Column>
          );
          if (!placed) return column;
          return (
            <div key={i} className={cn("flex min-w-0", +d === +now && "bg-primary/[0.04]")}>
              {column}
              <div
                className="relative shrink-0 border-l border-dashed border-border"
                style={{ width: SHEET_STRIP_PX, height: (range.last - range.first) * range.px }}
              >
                <SheetStrip items={placed.items} lanes={placed.lanes} tags={tags} top={top} />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
