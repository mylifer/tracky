import type { DayBucket, Tag } from "../api";
import { formatDuration } from "../api";
import { addDays, isoDate, today } from "../lib/dates";
import { tagColor } from "../lib/tags";
import { cn } from "../lib/utils";

const WEEKDAYS = ["Pzt", "Sal", "Çar", "Per", "Cum", "Cmt", "Paz"];

/** Ay takvimi: her gün toplam süre, hedefe göre yoğunluk ve kategori şeridi. */
export default function MonthCalendar({
  from,
  days,
  tags,
  dailyHours,
  dayStatus,
  onSelectDay,
}: {
  from: Date;
  days: DayBucket[];
  tags: Map<string, Tag>;
  dailyHours: number;
  dayStatus?: Map<string, { stale: number; pending: number }>;
  onSelectDay: (iso: string) => void;
}) {
  const lead = (from.getDay() + 6) % 7;
  const target = Math.max(1, dailyHours * 3600);
  const now = today();

  return (
    <div className="grid grid-cols-7 gap-1.5">
      {WEEKDAYS.map((w) => (
        <div key={w} className="px-1.5 pb-1 text-[11px] font-medium text-muted-foreground">
          {w}
        </div>
      ))}
      {Array.from({ length: lead }, (_, i) => (
        <div key={`b${i}`} />
      ))}
      {days.map((d, i) => {
        const date = addDays(from, i);
        const iso = isoDate(date);
        const future = date > now;
        const isToday = +date === +now;
        const level = Math.min(1, d.seconds / target);
        const st = dayStatus?.get(iso);
        const statusLabel = st
          ? [st.stale > 0 ? `${st.stale} uyumsuz satır` : "", st.pending > 0 ? `${st.pending} aktarılmamış satır` : ""]
              .filter(Boolean)
              .join(" · ")
          : null;
        const tip = [d.seconds ? `${formatDuration(d.seconds)} çalışma` : null, statusLabel]
          .filter(Boolean)
          .join(" · ");
        return (
          // Gelecek günler soluk ama açılabilir: o günün toplantıları görünür.
          <button
            key={i}
            onClick={() => onSelectDay(iso)}
            title={tip || undefined}
            className={cn(
              "relative flex min-h-[84px] flex-col items-start overflow-hidden rounded-lg border p-2 text-left transition-colors hover:border-primary/60",
              future && "opacity-50",
            )}
            style={{ background: `color-mix(in srgb, var(--primary) ${Math.round(level * 16)}%, var(--card))` }}
          >
            <div className="flex w-full items-center justify-between gap-1">
              <span
                className={cn(
                  "grid size-5 place-items-center rounded-full text-[11px] font-semibold tabular",
                  isToday ? "bg-primary text-primary-foreground" : "text-muted-foreground",
                )}
              >
                {date.getDate()}
              </span>
              {st && (
                <span
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[9.5px] font-medium tabular",
                    st.stale > 0
                      ? "bg-amber-500/20 text-amber-700 dark:text-amber-300"
                      : "bg-sky-500/15 text-sky-700 dark:text-sky-300",
                  )}
                >
                  <i className={cn("size-1.5 rounded-full", st.stale > 0 ? "bg-amber-500" : "bg-sky-500")} />
                  {st.stale > 0 ? st.stale : st.pending}
                </span>
              )}
            </div>
            {d.seconds > 0 && (
              <>
                <span className="mt-auto max-w-full truncate text-[14px] font-semibold tabular">
                  {compact(d.seconds)}
                </span>
                <span className="absolute inset-x-0 bottom-0 flex h-[3px]">
                  {d.categories.map((c) => (
                    <i
                      key={c.id ?? "none"}
                      style={{ flexGrow: c.seconds, background: tagColor(c.id ? tags.get(c.id) : undefined) }}
                    />
                  ))}
                </span>
              </>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** Dar hücreler için: "7,6 sa", "45 dk". */
function compact(secs: number): string {
  if (secs < 3600) return `${Math.max(1, Math.round(secs / 60))} dk`;
  return `${(secs / 3600).toLocaleString("tr-TR", { maximumFractionDigits: 1 })} sa`;
}
