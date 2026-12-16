import { formatDuration } from "../../api";
import { formatTime } from "../../lib/dates";
import { cn } from "../../lib/utils";

/**
 * Zaman bloğu boyutlandırılırken veya taşınırken bloğun sağında beliren,
 * 2 satırlı kompakt ve canlı saat göstergesi:
 *   Satır 1: ● 15:00 – 16:00
 *   Satır 2: 1sa  +15dk
 */
export function ResizePill({
  y,
  start,
  end,
  color,
  origDurationMs,
  guideY,
}: {
  /** Kapsülün dikey merkez konumu (px). */
  y: number;
  start: number;
  end: number;
  color: string;
  /** Boyutlandırmada süre farkını (+15dk / −15dk) göstermek için başlangıç süresi (ms). */
  origDurationMs?: number;
  /** Boyutlandırılan kenar boyunca ince rehber çizgisi (px). */
  guideY?: number;
}) {
  const durMs = Math.max(0, end - start);
  const rangeLabel = `${formatTime(new Date(start))} – ${formatTime(new Date(end))}`;
  const durLabel = formatDuration(durMs / 1000);
  const diffMin = origDurationMs !== undefined ? Math.round((durMs - origDurationMs) / 60_000) : 0;

  return (
    <>
      {guideY !== undefined && (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-x-0 z-30 h-0.5 -translate-y-1/2 rounded-full"
          style={{ top: guideY, background: color }}
        />
      )}
      <span
        aria-hidden
        className="resize-pill-in pointer-events-none absolute z-40 -translate-y-1/2 rounded-lg border border-border bg-popover/95 px-2.5 py-1.5 shadow-lg backdrop-blur-sm transition-[top] duration-75 ease-out"
        style={{ top: y, left: "calc(100% + 10px)" }}
      >
        <span
          className="absolute top-1/2 -left-[5px] size-2 -translate-y-1/2 rotate-45 border-b border-l border-border bg-popover/95"
          aria-hidden
        />
        <span className="flex items-center gap-1.5 whitespace-nowrap">
          <i className="size-2 shrink-0 rounded-full" style={{ background: color }} />
          <span
            key={rangeLabel}
            className="resize-pill-tick inline-block text-[11px] leading-tight font-semibold text-foreground tabular"
          >
            {rangeLabel}
          </span>
        </span>
        <span className="mt-0.5 flex items-center gap-1.5 pl-3.5 whitespace-nowrap text-[10px] leading-tight text-muted-foreground tabular">
          <span>{durLabel}</span>
          {diffMin !== 0 && (
            <span
              className={cn(
                "rounded px-1 py-px font-medium",
                diffMin > 0 ? "bg-success/15 text-success" : "bg-amber-500/15 text-amber-700 dark:text-amber-400",
              )}
            >
              {diffMin > 0 ? `+${diffMin}dk` : `−${Math.abs(diffMin)}dk`}
            </span>
          )}
        </span>
      </span>
    </>
  );
}
