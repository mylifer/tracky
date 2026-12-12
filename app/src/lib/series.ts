import { useEffect, useState } from "react";
import { api } from "../api";
import { addMonths, daysInMonth, formatDate, isoDate, startOfMonth, today } from "./dates";
import { CHANGED, useChanged } from "./feedback";
import { timesheetRows, startedBefore, type Insights } from "./insights";

/** Değişim grafiğinin adımı. */
export type Grain = "week" | "month" | "year";

export const GRAINS: { id: Grain; label: string }[] = [
  { id: "week", label: "Haftalık" },
  { id: "month", label: "Aylık" },
  { id: "year", label: "Yıllık" },
];

/** Aylık grafikte ay, yıllıkta yıl sayısı (süren dahil). */
export const MONTHS = 12;
export const YEARS = 3;

/** Grafiğin ekseni ve proje → değer (saniye) serileri, eskiden yeniye; son öğe süren dönem. */
export type GrainSeries = { labels: string[]; tipLabels: string[]; values: Map<string, number[]> };

type MonthTotals = Map<string, number>;

/**
 * Biten ayların toplamları (kaynak ve ay anahtarıyla); süren ay hep yeniden okunur. Veri
 * değişince (atama, kayıt, eşitleme) boşaltılır.
 */
const cache = new Map<string, MonthTotals>();
let cacheGen = 0;
if (typeof window !== "undefined") {
  window.addEventListener(CHANGED, () => {
    cacheGen += 1;
    cache.clear();
  });
}

/** Ayın proje toplamları: zaman çizelgesine yazılan saat ya da takip edilen süre (saniye). */
async function monthTotals(source: Insights["source"], month: Date, now: Date): Promise<MonthTotals> {
  const key = `${source}:${isoDate(month)}`;
  const current = +month === +startOfMonth(now);
  const hit = cache.get(key);
  if (hit && !current) return hit;
  const gen = cacheGen;
  const days = daysInMonth(month);
  const out: MonthTotals = new Map();
  if (source === "timesheet") {
    const elapsed = current ? now.getDate() : days;
    for (const e of await timesheetRows(month, elapsed)) {
      if (!e.projectId || !startedBefore(e, now)) continue;
      out.set(e.projectId, (out.get(e.projectId) ?? 0) + e.hours * 3600);
    }
  } else {
    const r = await api.report(isoDate(month), days, false);
    for (const b of r.projects) if (b.id) out.set(b.id, b.seconds);
  }
  if (!current && gen === cacheGen) cache.set(key, out);
  return out;
}

const monthFmt = new Intl.DateTimeFormat("tr-TR", { month: "short" });
const monthLongFmt = new Intl.DateTimeFormat("tr-TR", { month: "long", year: "numeric" });

function weekly(data: Insights): GrainSeries {
  const last = data.periods.length - 1;
  return {
    labels: data.periods.map((p) => formatDate(new Date(p))),
    tipLabels: data.periods.map((p, i) => {
      const start = new Date(p);
      const end = new Date(start);
      end.setDate(end.getDate() + 6);
      return i === last ? "Bu hafta (sürüyor)" : `${formatDate(start)} – ${formatDate(end)}`;
    }),
    values: data.weekly,
  };
}

/** Ayları (eskiden yeniye) gruplara toplar: `group(i)` ayın düştüğü sütun. */
function collect(months: MonthTotals[], columns: number, group: (i: number) => number): Map<string, number[]> {
  const values = new Map<string, number[]>();
  months.forEach((m, i) => {
    for (const [id, v] of m) {
      const s = values.get(id) ?? new Array<number>(columns).fill(0);
      s[group(i)] += v;
      values.set(id, s);
    }
  });
  return values;
}

/**
 * Projeler, Müşteriler ve proje sayfasındaki değişim grafiğinin verisi. Haftalık seri sayfanın
 * verisinden gelir; aylık ve yıllık seriler ilk istendiklerinde ay ay okunur.
 */
export function useGrainSeries(data: Insights | null, grain: Grain): GrainSeries | null {
  const [loaded, setLoaded] = useState<{ key: string; series: GrainSeries } | null>(null);
  const [version, setVersion] = useState(0);
  useChanged(() => {
    cacheGen += 1;
    cache.clear();
    setVersion((v) => v + 1);
  });
  const source = data?.source;
  const key = `${source}:${grain}:${version}`;

  useEffect(() => {
    if (!source || grain === "week") return;
    let live = true;
    const now = new Date();
    const thisMonth = startOfMonth(today());
    const count = grain === "month" ? MONTHS : (YEARS - 1) * 12 + thisMonth.getMonth() + 1;
    const first = addMonths(thisMonth, 1 - count);
    const months = Array.from({ length: count }, (_, i) => addMonths(first, i));
    // Sırayla: depo her ayda kısa süre kilitli kalır, takip araya girebilir.
    (async () => {
      const totals: MonthTotals[] = [];
      for (const m of months) totals.push(await monthTotals(source, m, now));
      return totals;
    })().then(
      (totals) => {
        if (!live) return;
        if (grain === "month") {
          setLoaded({
            key,
            series: {
              labels: months.map((m) => monthFmt.format(m)),
              tipLabels: months.map((m, i) => {
                const name = monthLongFmt.format(m);
                return i === months.length - 1 ? `${name} (sürüyor)` : name;
              }),
              values: collect(totals, months.length, (i) => i),
            },
          });
        } else {
          const years = Array.from({ length: YEARS }, (_, i) => thisMonth.getFullYear() - YEARS + 1 + i);
          setLoaded({
            key,
            series: {
              labels: years.map(String),
              tipLabels: years.map((y, i) => (i === years.length - 1 ? `${y} (sürüyor)` : String(y))),
              values: collect(totals, years.length, (i) => months[i].getFullYear() - years[0]),
            },
          });
        }
      },
      () => live && setLoaded(null),
    );
    return () => {
      live = false;
    };
  }, [source, grain, key]);

  if (!data) return null;
  if (grain === "week") return weekly(data);
  return loaded?.key === key ? loaded.series : null;
}

/** `ids` projelerinin serilerinin toplamı. */
export function sumSeries(series: GrainSeries, ids: string[]): number[] {
  const out = new Array<number>(series.labels.length).fill(0);
  for (const id of ids) series.values.get(id)?.forEach((v, i) => (out[i] += v));
  return out;
}
