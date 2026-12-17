import { useCallback, useEffect, useState } from "react";
import { api, formatDuration, type Budgets, type Client, type Rule, type Tag, type TimesheetEntry } from "../api";
import {
  addDays,
  daysBetween,
  daysInMonth,
  formatDate,
  isoDate,
  parseIsoDate,
  startOfMonth,
  startOfWeek,
  today,
} from "./dates";
import { CHANGED, friendlyError, useChanged } from "./feedback";

/** Özel aralık: iki uç da dahil (YYYY-MM-DD). */
export type CustomRange = { start: string; end: string };

/** Müşteriler ve Projeler sayfalarındaki dönem seçimi. */
export type Period = "week" | "month" | "lastMonth" | "quarter" | "year" | CustomRange;
export type FixedPeriod = Exclude<Period, CustomRange>;

export const PERIODS: { id: FixedPeriod; label: string }[] = [
  { id: "week", label: "Bu hafta" },
  { id: "month", label: "Bu ay" },
  { id: "lastMonth", label: "Geçen ay" },
  { id: "quarter", label: "Son 3 ay" },
  { id: "year", label: "Son 12 ay" },
];

const PERIOD_WORD: Record<FixedPeriod, string> = {
  week: "bu hafta",
  month: "bu ay",
  lastMonth: "geçen ay",
  quarter: "son 3 ay",
  year: "son 12 ay",
};

/** Özel aralığın kısa adı: "3 Kas – 14 Kas", tek günse "3 Kas". */
export function customLabel({ start, end }: CustomRange): string {
  const s = parseIsoDate(start);
  const e = parseIsoDate(end);
  if (start === end) return formatDate(s);
  return s.getFullYear() === e.getFullYear() && s.getFullYear() === today().getFullYear()
    ? `${formatDate(s)} – ${formatDate(e)}`
    : `${formatDate(s)} ${s.getFullYear()} – ${formatDate(e)} ${e.getFullYear()}`;
}

/** Dönemin cümle içindeki adı ("bu hafta 12sa", "3 Kas – 14 Kas"). */
export function periodWord(period: Period): string {
  return typeof period === "string" ? PERIOD_WORD[period] : customLabel(period);
}

const PREV_PERIOD_LABEL: Record<FixedPeriod, string> = {
  week: "Önceki hafta",
  month: "Önceki ay",
  lastMonth: "Önceki ay",
  quarter: "Önceki 3 ay",
  year: "Önceki 12 ay",
};

const PREV_PERIOD_EMPTY: Record<FixedPeriod, string> = {
  week: "Önceki haftada kayıt yok",
  month: "Önceki ayda kayıt yok",
  lastMonth: "Önceki ayda kayıt yok",
  quarter: "Önceki 3 ayda kayıt yok",
  year: "Önceki 12 ayda kayıt yok",
};

/** Seçilen dönemin kıyaslandığı önceki dönemin sütun/başlık adı ("Önceki hafta", "Önceki ay"…). */
export function prevPeriodLabel(period: Period): string {
  if (typeof period === "string") return PREV_PERIOD_LABEL[period];
  const s = parseIsoDate(period.start);
  const e = parseIsoDate(period.end);
  const days = Math.abs(daysBetween(s, e)) + 1;
  return days === 1 ? "Önceki gün" : `Önceki ${days} gün`;
}

/** Önceki dönemde kayıt yokken gösterilecek döneme özgü not ("Önceki haftada kayıt yok"…). */
export function prevPeriodEmpty(period: Period): string {
  if (typeof period === "string") return PREV_PERIOD_EMPTY[period];
  const s = parseIsoDate(period.start);
  const e = parseIsoDate(period.end);
  const days = Math.abs(daysBetween(s, e)) + 1;
  return days === 1 ? "Önceki günde kayıt yok" : `Önceki ${days} günde kayıt yok`;
}

const hoursFmt = new Intl.NumberFormat("tr-TR", { maximumFractionDigits: 2 });
/** Zaman çizelgesi saati (ondalık): "7,5 sa". */
export const formatHours = (h: number) => `${hoursFmt.format(h)} sa`;

/** Grafiklerdeki hafta sayısı. */
export const WEEKS = 26;

/** Rapor aralığı: `start` gününden `days` gün; `until` verilirse o anda kesilir. */
export type Range = { start: Date; days: number; until?: Date };

/**
 * Dönemin ve kıyaslandığı önceki dönemin aralığı. Süren dönem, önceki dönemin aynı
 * noktasıyla kıyaslanır (ayın 6'sı, geçen ayın 6'sıyla): yarım dönem tam dönemle
 * kıyaslanıp hep düşüş gibi görünmesin.
 */
export function periodRanges(period: Period, now: Date): { cur: Range; prev: Range; versus: string } {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (typeof period !== "string") {
    // Aynı uzunluktaki önceki aralıkla; aralık bugünü içeriyorsa önceki aralığın aynı anına kadar.
    const rawStart = parseIsoDate(period.start);
    const rawEnd = parseIsoDate(period.end);
    const [start, end] = rawEnd < rawStart ? [rawEnd, rawStart] : [rawStart, rawEnd];
    const days = daysBetween(start, end) + 1;
    const live = day >= start && day <= end;
    return {
      cur: { start, days },
      prev: { start: addDays(start, -days), days, until: live ? shiftDays(now, -days) : undefined },
      versus: `önceki ${days} güne göre`,
    };
  }
  switch (period) {
    case "week": {
      const start = startOfWeek(day);
      return {
        cur: { start, days: 7 },
        prev: { start: addDays(start, -7), days: 7, until: shiftDays(now, -7) },
        versus: "geçen haftanın aynı anına göre",
      };
    }
    case "month": {
      const start = startOfMonth(day);
      const prevStart = new Date(start.getFullYear(), start.getMonth() - 1, 1);
      const prevDay = Math.min(now.getDate(), daysInMonth(prevStart));
      const until = new Date(prevStart);
      until.setDate(prevDay);
      until.setHours(now.getHours(), now.getMinutes(), now.getSeconds());
      return {
        cur: { start, days: daysInMonth(start) },
        prev: { start: prevStart, days: daysInMonth(prevStart), until },
        versus: "geçen ayın aynı gününe göre",
      };
    }
    case "lastMonth": {
      // Biten ay: önceki ayın tamamıyla kıyaslanır.
      const start = new Date(day.getFullYear(), day.getMonth() - 1, 1);
      const prevStart = new Date(day.getFullYear(), day.getMonth() - 2, 1);
      return {
        cur: { start, days: daysInMonth(start) },
        prev: { start: prevStart, days: daysInMonth(prevStart) },
        versus: "önceki aya göre",
      };
    }
    case "quarter":
    case "year": {
      const days = period === "quarter" ? 91 : 365;
      const start = addDays(day, 1 - days);
      return {
        cur: { start, days },
        prev: { start: addDays(start, -days), days, until: shiftDays(now, -days) },
        versus: period === "quarter" ? "önceki 3 aya göre" : "önceki 12 aya göre",
      };
    }
  }
}

/** Aynı duvar saatinde `n` gün önce/sonra (yaz saati geçişinde de). */
function shiftDays(t: Date, n: number): Date {
  const r = new Date(t);
  r.setDate(r.getDate() + n);
  return r;
}

/** Değişim oranı; önceki dönem boşsa `null` ("yeni"), iki dönem de boşsa 0. */
export function change(cur: number, prev: number): number | null {
  if (prev > 0) return (cur - prev) / prev;
  return cur > 0 ? null : 0;
}

/** `ids` için haftalık serilerin toplamı. */
export function sumWeekly(weekly: Map<string, number[]>, ids: string[], weeks: number): number[] {
  const out = new Array<number>(weeks).fill(0);
  for (const id of ids) weekly.get(id)?.forEach((v, i) => (out[i] += v));
  return out;
}

export function sumOf(map: Map<string, number>, ids: string[]): number {
  return ids.reduce((s, id) => s + (map.get(id) ?? 0), 0);
}

export type Insights = {
  tags: Tag[];
  /** Arşivdekiler dahil tüm projeler (toplamlara sayılırlar). */
  projects: Tag[];
  clients: Client[];
  /** Proje → müşteri. */
  links: Record<string, string>;
  rules: Rule[];
  budgets: Budgets | null;
  /**
   * Ana sayının kaynağı: zaman çizelgesi varsa ona yazılan saat (aslolan), yoksa takip edilen
   * süre. `weekly`, `cur` ve `prev` bu kaynaktandır (saniye).
   */
  source: "timesheet" | "tracked";
  /** Hafta başları (eskiden yeniye); son hafta süren hafta. */
  periods: string[];
  /** Proje → haftalık süre (saniye), `periods` sırasıyla. */
  weekly: Map<string, number[]>;
  /** Proje → seçilen dönemdeki süre (saniye). */
  cur: Map<string, number>;
  /** Proje → önceki dönemin aynı noktasına kadarki süre. */
  prev: Map<string, number>;
  /** Proje → seçilen dönemde takip edilen süre (saniye; ana sayı çizelgeyse küçük yazılır). */
  tracked: Map<string, number>;
  versus: string;
};

/** Ana sayının biçimi: çizelge saati "96,75 sa", takip edilen süre "23sa 26dk". */
export function formatMain(data: Pick<Insights, "source">, seconds: number): string {
  return data.source === "timesheet" ? formatHours(seconds / 3600) : formatDuration(seconds);
}

/** Bir istekte istenen en çok gün (tek çağrıda takvim bir kez okunur). */
const CHUNK = 400;

/** `[start, start + days)` günlerinin zaman çizelgesi satırları. */
export async function timesheetRows(start: Date, days: number): Promise<TimesheetEntry[]> {
  if (days <= CHUNK) return api.timesheetRows(isoDate(start), days);
  const chunks: Promise<TimesheetEntry[]>[] = [];
  for (let i = 0; i < days; i += CHUNK)
    chunks.push(api.timesheetRows(isoDate(addDays(start, i)), Math.min(CHUNK, days - i)));
  return (await Promise.all(chunks)).flat();
}

/** `weeks` haftalık grafik için Pazartesi başlangıçları (eskiden yeniye, `YYYY-MM-DD`). */
export function weekPeriodStarts(weeks: number): string[] {
  const last = startOfWeek(today());
  return Array.from({ length: weeks }, (_, i) => isoDate(addDays(last, (i - (weeks - 1)) * 7)));
}

/** Satır `t` anından önce başlamış mı (yerel tarih ve saat). */
export function startedBefore(e: TimesheetEntry, t: Date): boolean {
  const day = isoDate(t);
  if (e.date !== day) return e.date < day;
  const hm = `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`;
  return e.start.slice(0, 5) <= hm;
}

/**
 * `[start, start + days)` günlerinde zaman çizelgesine yazılan toplam saat (saniye); `until`
 * verilirse o andan sonra başlayan satırlar sayılmaz (yoksa şimdi). Zaman çizelgesi (projesiyle)
 * kurulmamışsa `null`.
 */
export async function timesheetTotal(start: Date, days: number, until?: Date): Promise<number | null> {
  const sheets = (await api.timesheetConfig()).timesheets.filter((t) => t.projects.length > 0);
  if (sheets.length === 0) return null;
  const cut = until ?? new Date();
  const end = Math.min(days, Math.max(0, daysBetween(start, today()) + 1));
  const rows = end > 0 ? await timesheetRows(start, end) : [];
  return rows.reduce((s, e) => s + (e.projectId && startedBefore(e, cut) ? e.hours * 3600 : 0), 0);
}

/** `YYYY-MM-DD` ya da RFC3339 hafta başlangıcını yerel tarihe çevirir. */
function parsePeriod(p: string): Date {
  return p.includes("T") ? new Date(p) : parseIsoDate(p);
}

/**
 * `periods` haftalarında (hafta başları, eskiden yeniye) proje başına zaman çizelgesine yazılan
 * saat (saniye; Eğilimler). Zaman çizelgesi (projesiyle) kurulmamışsa `null`.
 */
export async function timesheetWeekly(periods: string[]): Promise<Map<string, number[]> | null> {
  if (periods.length === 0) return new Map();
  const start = parsePeriod(periods[0]);
  const week = { start, days: 7 * periods.length };
  return (await fromTimesheet(week, week, periods, new Date()))?.weekly ?? null;
}

type Sheet = { cur: Map<string, number>; prev: Map<string, number>; weekly: Map<string, number[]> };

/**
 * Zaman çizelgesinden dönem, önceki dönem ve haftalık seriler (saniye). Başlamamış satırlar
 * sayılmaz. Zaman çizelgesi (projesiyle) kurulmamışsa `null`.
 */
async function fromTimesheet(cur: Range, prev: Range, periods: string[], now: Date): Promise<Sheet | null> {
  const sheets = (await api.timesheetConfig()).timesheets.filter((t) => t.projects.length > 0);
  if (sheets.length === 0) return null;
  const weekStarts = periods.map(parsePeriod);
  const day = today();
  const from = [prev.start, weekStarts[0] ?? cur.start].reduce((a, b) => (b < a ? b : a), cur.start);
  const curEnd = addDays(cur.start, cur.days);
  const seriesEnd = weekStarts.length > 0 ? addDays(weekStarts[weekStarts.length - 1], 7) : curEnd;
  const wantEnd = seriesEnd > curEnd ? seriesEnd : curEnd;
  const end = wantEnd < addDays(day, 1) ? wantEnd : addDays(day, 1);
  const days = Math.max(0, daysBetween(from, end));
  const rows = days > 0 ? await timesheetRows(from, days) : [];
  const out: Sheet = { cur: new Map(), prev: new Map(), weekly: new Map() };
  const add = (m: Map<string, number>, id: string, v: number) => m.set(id, (m.get(id) ?? 0) + v);
  const inRange = (d: Date, r: Range) => d >= r.start && d < addDays(r.start, r.days);
  for (const e of rows) {
    if (!e.projectId || !startedBefore(e, now)) continue;
    const secs = e.hours * 3600;
    const d = parseIsoDate(e.date);
    if (inRange(d, cur)) add(out.cur, e.projectId, secs);
    if (inRange(d, prev) && (!prev.until || startedBefore(e, prev.until))) add(out.prev, e.projectId, secs);
    let w = -1;
    for (let i = 0; i < weekStarts.length && weekStarts[i] <= d; i++) w = i;
    if (w >= 0 && d < addDays(weekStarts[weekStarts.length - 1], 7)) {
      const series = out.weekly.get(e.projectId) ?? new Array<number>(weekStarts.length).fill(0);
      series[w] += secs;
      out.weekly.set(e.projectId, series);
    }
  }
  return out;
}

/** Sayfalar arası geçişte anlık açılış için bellek önbelleği (stale-while-revalidate). */
const insightsCache = new Map<string, { data: Insights; version: number; at: number }>();
let insightsVersion = 0;
const FRESH_MS = 30_000;
if (typeof window !== "undefined") {
  window.addEventListener(CHANGED, () => {
    insightsVersion += 1;
  });
}

function periodKey(period: Period): string {
  return typeof period === "string" ? period : `${period.start}:${period.end}`;
}

async function fetchInsights(period: Period): Promise<Insights> {
  const now = new Date();
  const { cur, prev, versus } = periodRanges(period, now);
  const report = (r: Range) => api.report(isoDate(r.start), r.days, false, r.until?.toISOString());
  const toMap = (buckets: { id: string | null; seconds: number }[]) =>
    new Map(buckets.flatMap((b) => (b.id ? [[b.id, b.seconds] as const] : [])));
  const expectedPeriods = weekPeriodStarts(WEEKS);
  const [t, trends, budgets, c, p, sheet] = await Promise.all([
    api.taxonomy(),
    api.trends(WEEKS),
    api.budgets().catch(() => null),
    report(cur),
    report(prev),
    fromTimesheet(cur, prev, expectedPeriods, now).catch(() => null),
  ]);
  const weekly = new Map<string, number[]>();
  for (const s of trends.projects) if (s.id) weekly.set(s.id, s.seconds);
  const tracked = toMap(c.projects);
  return {
    tags: t.tags,
    projects: t.tags.filter((x) => x.kind === "project"),
    clients: t.clients,
    links: t.projectClients,
    rules: t.rules,
    budgets,
    source: sheet ? "timesheet" : "tracked",
    periods: sheet && trends.periods.length < expectedPeriods.length ? expectedPeriods : trends.periods,
    weekly: sheet?.weekly ?? weekly,
    cur: sheet?.cur ?? tracked,
    prev: sheet?.prev ?? toMap(p.projects),
    tracked,
    versus,
  };
}

/** Arka planda Müşteriler ve Projeler önbelleğini sessizce doldurur (ilk açılış 0 ms olsun). */
export function prefetchInsights(period: Period = "month"): void {
  const key = periodKey(period);
  const cached = insightsCache.get(key);
  if (cached && cached.version === insightsVersion && Date.now() - cached.at < FRESH_MS) return;
  const fetchVersion = insightsVersion;
  fetchInsights(period).then(
    (next) => {
      const cur = insightsCache.get(key);
      if (fetchVersion === insightsVersion && (!cur || fetchVersion >= cur.version)) {
        insightsCache.set(key, { data: next, version: fetchVersion, at: Date.now() });
      }
    },
    () => {},
  );
}

/** Müşteriler ve Projeler sayfalarının verisi; önbellekten anında açılır, değişince arka planda yenilenir. */
export function useInsights(period: Period) {
  const key = periodKey(period);
  const [loaded, setLoaded] = useState<{ key: string; data: Insights } | null>(() => {
    const c = insightsCache.get(key);
    return c ? { key, data: c.data } : null;
  });
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => {
    insightsVersion += 1;
    setVersion((v) => v + 1);
  }, []);
  useChanged(reload);

  useEffect(() => {
    const cached = insightsCache.get(key);
    if (cached) setLoaded({ key, data: cached.data });
    // Veri değişmediyse ve son 30 sn içinde yüklendiyse gereksiz tekrar sorgulama yapma.
    if (cached && cached.version === insightsVersion && Date.now() - cached.at < FRESH_MS) return;

    let live = true;
    const fetchVersion = insightsVersion;

    fetchInsights(period).then(
      (next) => {
        if (!live) return;
        insightsCache.set(key, { data: next, version: fetchVersion, at: Date.now() });
        setLoaded({ key, data: next });
        setError(null);
      },
      (e) => live && setError(friendlyError(e)),
    );
    return () => {
      live = false;
    };
  }, [key, period, version]);

  const data = loaded?.key === key ? loaded.data : null;
  return { data, error, reload };
}
