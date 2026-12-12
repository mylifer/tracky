/**
 * Toplantı katılımının metinleri: takvimdeki toplantı bloğunda ve menüsünde gösterilir.
 * Saf işlevler; karar Rust tarafında (tracky_core::attendance).
 */
import type { Attendance, CalendarMeeting, Meeting } from "../api";
import { formatTime } from "./dates";

const span = (a: string, b: string) => `${formatTime(new Date(a))}–${formatTime(new Date(b))}`;

/** Zaman çizelgesine katılmadın diye girmiyor mu? */
export function isSkipped(a: Attendance | null | undefined): boolean {
  return a?.status === "skipped";
}

/** Süresi davetten farklı mı (görüşmeye göre ya da çakışan toplantıdan dolayı)? */
export function isAdjusted(m: Meeting, a: Attendance | null | undefined): boolean {
  return (
    !!a &&
    a.status !== "skipped" &&
    (+new Date(a.start) !== +new Date(m.start) || +new Date(a.end) !== +new Date(m.end))
  );
}

/** Katılımın tek satırlık açıklaması; söylenecek bir şey yoksa `null`. */
export function attendanceLine(m: Meeting, a: Attendance | null | undefined): string | null {
  if (!a) return null;
  if (a.status === "skipped") {
    return a.auto ? `Katılmadın görünüyor${a.reason ? `: ${a.reason}` : ""}` : "Katılmadın olarak işaretlendi";
  }
  const parts: string[] = [];
  if (a.call) parts.push(`Görüşme ${span(a.call[0], a.call[1])}`);
  if (isAdjusted(m, a)) parts.push(`çizelgeye ${span(a.start, a.end)} girer`);
  if (!a.auto && a.status === "attended") parts.push("katıldın olarak işaretlendi");
  if (parts.length === 0) return null;
  const line = parts.join(" · ");
  return line.charAt(0).toUpperCase() + line.slice(1);
}

/** Tek bir toplantı için geçerli üst süre sınırı (tüm günlük/hatalı etkinlikler hariç tutulur). */
export const MAX_MEETING_SECONDS = 8 * 3600;

/**
 * Toplantının gerçekleşen (katılım düzeltmesi uygulanmış ve isteğe bağlı `nowMs` ile kırpılmış)
 * zaman aralığını ve süresini döndürür. Yoksayılan, katılınmayan, başlamamış ya da 8 saatten
 * uzun tüm-gün etkinlikleri için `null`.
 */
export function effectiveMeetingBounds(
  m: Pick<CalendarMeeting, "start" | "end" | "ignored" | "attendance">,
  nowMs?: number,
): { startMs: number; endMs: number; seconds: number } | null {
  if (m.ignored || isSkipped(m.attendance)) return null;
  const startMs = Date.parse(m.attendance?.start ?? m.start);
  const rawEndMs = Date.parse(m.attendance?.end ?? m.end);
  if (!Number.isFinite(startMs) || !Number.isFinite(rawEndMs)) return null;
  const endMs = nowMs !== undefined ? Math.min(rawEndMs, nowMs) : rawEndMs;
  const seconds = (endMs - startMs) / 1000;
  if (seconds <= 0 || seconds > MAX_MEETING_SECONDS) return null;
  return { startMs, endMs, seconds };
}

/**
 * Bir toplantının (`[startMs, endMs)`) verilen zirve saat dilimleriyle (`0..23`) kesişen
 * toplam süresini saat sınırlarından bölerek (saniye) hesaplar.
 */
export function meetingPeakOverlapSeconds(startMs: number, endMs: number, peakHours: ReadonlySet<number>): number {
  if (!(endMs > startMs) || peakHours.size === 0) return 0;
  let total = 0;
  let cursor = startMs;
  while (cursor < endMs) {
    const d = new Date(cursor);
    const nextHour = new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours() + 1, 0, 0, 0).getTime();
    const segEnd = Math.min(endMs, nextHour > cursor ? nextHour : cursor + 3600_000);
    if (peakHours.has(d.getHours())) {
      total += (segEnd - cursor) / 1000;
    }
    cursor = segEnd;
  }
  return total;
}

/**
 * Bloğa adını veren toplantı: katılınan (yoksayılmamış, katılmadın denmemiş) ve süresinin ya da
 * bloğun yarısından çoğu blokta geçen; birden çoksa blokta en uzun süren. Bloğun ucuna değen
 * toplantı ad vermez. Zaman çizelgesi de bloğun satırını bu adla yazar
 * (tracky_core::timesheet::named_by). Yoksa `null`.
 */
export function blockMeeting(meetings: CalendarMeeting[], start: number, end: number): CalendarMeeting | null {
  let best: CalendarMeeting | null = null;
  let most = 0;
  for (const m of meetings) {
    if (m.ignored || isSkipped(m.attendance)) continue;
    const a = +new Date(m.attendance?.start ?? m.start);
    const b = +new Date(m.attendance?.end ?? m.end);
    const inside = Math.min(b, end) - Math.max(a, start);
    if (inside <= 0 || inside * 2 <= Math.min(b - a, end - start)) continue;
    if (inside > most) [best, most] = [m, inside];
  }
  return best;
}
