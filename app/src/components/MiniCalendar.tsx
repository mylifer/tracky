import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { addDays, addMonths, formatMonth, isoDate, parseIsoDate, startOfMonth, startOfWeek, today } from "../lib/dates";
import { cn } from "../lib/utils";

const WEEKDAYS = ["P", "S", "Ç", "P", "C", "C", "P"];
const WEEKDAY_NAMES = ["Pazartesi", "Salı", "Çarşamba", "Perşembe", "Cuma", "Cumartesi", "Pazar"];
const dayLabel = new Intl.DateTimeFormat("tr-TR", { day: "numeric", month: "long", year: "numeric", weekday: "long" });

/**
 * Outlook'taki gibi küçük ay takvimi: seçili dönem (gün, hafta ya da ay) vurgulanır, bugün
 * dolu daireyle gösterilir; bir güne tıklayınca o tarihe gidilir. Ay okları yalnızca
 * takvimin gösterdiği ayı değiştirir, seçimi değil.
 */
export default function MiniCalendar({
  start,
  days,
  onSelect,
  max,
  closedDays,
  className,
}: {
  /** Seçili dönemin ilk günü (YYYY-MM-DD). */
  start: string;
  /** Seçili dönemin gün sayısı. */
  days: number;
  onSelect: (iso: string) => void;
  /** Bu tarihten sonrası seçilemez (YYYY-MM-DD). */
  max?: string;
  /** Kapatılmış günler (YYYY-MM-DD): yeşil çerçeveyle gösterilir. */
  closedDays?: ReadonlySet<string>;
  className?: string;
}) {
  const selStart = parseIsoDate(start);
  const selEnd = addDays(selStart, days - 1);
  const [shown, setShown] = useState(() => startOfMonth(selStart));

  // Seçim dışarıdan (oklar, kısayollar) başka aya geçince takvim de oraya kaysın.
  useEffect(() => {
    const s = parseIsoDate(start);
    const e = addDays(s, days - 1);
    setShown((m) => {
      const mEnd = addMonths(m, 1);
      return e < m || s >= mEnd ? startOfMonth(s) : m;
    });
  }, [start, days]);

  const now = today();
  const limit = max ? parseIsoDate(max) : null;
  const first = startOfWeek(shown);
  // Her zaman 6 satır: ay değişince takvimin yüksekliği oynamasın.
  const weeks = Array.from({ length: 6 }, (_, w) => Array.from({ length: 7 }, (_, d) => addDays(first, w * 7 + d)));
  const inSel = (d: Date) => d >= selStart && d <= selEnd;
  const title = formatMonth(shown);

  return (
    <div className={cn("rounded-xl border bg-card p-3 shadow-xs select-none", className)}>
      <div className="mb-2 flex items-center justify-between">
        <button
          type="button"
          className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          aria-label="Önceki ay"
          onClick={() => setShown((m) => addMonths(m, -1))}
        >
          <ChevronLeft className="size-4" />
        </button>
        <button
          type="button"
          className="rounded-md px-2 py-0.5 text-[13px] font-semibold hover:bg-muted"
          title="Bu aya dön"
          onClick={() => setShown(startOfMonth(now))}
        >
          {title.charAt(0).toUpperCase() + title.slice(1)}
        </button>
        <button
          type="button"
          className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30 disabled:hover:bg-transparent"
          aria-label="Sonraki ay"
          disabled={!!limit && addMonths(shown, 1) > limit}
          onClick={() => setShown((m) => addMonths(m, 1))}
        >
          <ChevronRight className="size-4" />
        </button>
      </div>
      <div role="grid" aria-label={title} className="grid grid-cols-7 gap-y-1 text-center">
        <div role="row" className="contents">
          {WEEKDAYS.map((w, i) => (
            <div
              key={i}
              role="columnheader"
              aria-label={WEEKDAY_NAMES[i]}
              className="pb-1 text-[11px] font-semibold text-foreground/80"
            >
              {w}
            </div>
          ))}
        </div>
        {weeks.map((week) => (
          <div key={isoDate(week[0])} role="row" className="contents">
            {week.map((d, col) => {
              const iso = isoDate(d);
              const selected = inSel(d);
              const prevSel = col > 0 && inSel(addDays(d, -1));
              const nextSel = col < 6 && inSel(addDays(d, 1));
              const outside = d.getMonth() !== shown.getMonth();
              const isToday = +d === +now;
              const disabled = !!limit && d > limit;
              const closed = !!closedDays?.has(iso);
              return (
                <div
                  key={iso}
                  role="gridcell"
                  aria-selected={selected}
                  className={cn(
                    "flex h-8 items-center justify-center",
                    selected && "bg-primary/15",
                    selected && !prevSel && "rounded-l-full",
                    selected && !nextSel && "rounded-r-full",
                  )}
                >
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={closed ? `${dayLabel.format(d)} (kapatıldı)` : dayLabel.format(d)}
                    title={closed ? "Gün kapatıldı" : undefined}
                    aria-current={isToday ? "date" : undefined}
                    onClick={() => onSelect(iso)}
                    className={cn(
                      "grid size-7 place-items-center rounded-full text-[12px] tabular transition-colors",
                      outside ? "text-muted-foreground" : "text-foreground",
                      !isToday && "hover:bg-primary/20",
                      isToday && "bg-primary font-semibold text-primary-foreground",
                      closed &&
                        (isToday
                          ? "ring-2 ring-emerald-500 ring-offset-1 ring-offset-card dark:ring-emerald-400"
                          : "ring-[1.5px] ring-emerald-500 ring-inset dark:ring-emerald-400"),
                      disabled && "opacity-35 hover:bg-transparent",
                    )}
                  >
                    {d.getDate()}
                  </button>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
