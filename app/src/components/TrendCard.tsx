import { useState } from "react";
import { formatMain, type Insights } from "../lib/insights";
import { GRAINS, sumSeries, useGrainSeries, type Grain } from "../lib/series";
import { Legend, LineChart } from "./charts";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";

const GRAIN_KEY = "kum.trend.grain";

function savedGrain(): Grain {
  try {
    const v = localStorage.getItem(GRAIN_KEY);
    if (GRAINS.some((g) => g.id === v)) return v as Grain;
  } catch {
    /* depolama kapalı */
  }
  return "week";
}

/** Bu dönemi önceki tam dönemle kıyaslayan kısa ad. */
const CURRENT: Record<Grain, [string, string]> = {
  week: ["Bu hafta", "geçen hafta"],
  month: ["Bu ay", "geçen ay"],
  year: ["Bu yıl", "geçen yıl"],
};

/**
 * Değişim grafiği: seçilen projelerin (ya da her serinin) haftalık, aylık ya da yıllık süresi.
 * Tek seride alanı dolu çizgi (karttaki küçük grafiğin büyüğü), birden çoksa çizgiler.
 */
export default function TrendCard({
  data,
  series,
  title = "Değişim",
  height = 220,
}: {
  data: Insights;
  /** Her çizgi: adı, rengi ve toplanan projeler. */
  series: { key: string; name: string; color: string; ids: string[] }[];
  title?: string;
  height?: number;
}) {
  const [grain, setGrainState] = useState<Grain>(savedGrain);
  const setGrain = (g: Grain) => {
    setGrainState(g);
    try {
      localStorage.setItem(GRAIN_KEY, g);
    } catch {
      /* tercih bu oturumla sınırlı kalır */
    }
  };
  const loaded = useGrainSeries(data, grain);
  const lines = loaded
    ? series.map((s) => ({ key: s.key, name: s.name, color: s.color, values: sumSeries(loaded, s.ids) }))
    : [];
  // Çok çizgide boş seriler grafiği kalabalıklaştırmasın.
  const shown = lines.length > 1 ? lines.filter((l) => l.values.some((v) => v > 0)) : lines;
  const total = loaded
    ? lines.reduce<number[]>((acc, l) => acc.map((v, i) => v + l.values[i]), new Array(loaded.labels.length).fill(0))
    : [];
  const n = total.length;
  const [curName, prevName] = CURRENT[grain];
  const fmt = (v: number) => formatMain(data, v);

  return (
    <section className="min-w-0 rounded-xl border bg-card px-4 py-3.5 shadow-xs" aria-label={title}>
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-2">
        <h3 className="text-[13px] font-semibold">{title}</h3>
        {n > 1 && (
          <span className="flex items-baseline gap-1.5 text-[11px] text-muted-foreground tabular">
            {curName} <span className="text-[13px] font-semibold text-foreground">{fmt(total[n - 1])}</span>
            <span>
              · {prevName} {fmt(total[n - 2])}
            </span>
          </span>
        )}
        <Tabs value={grain} onValueChange={(v) => setGrain(v as Grain)} className="ml-auto">
          <TabsList aria-label="Grafik adımı" className="h-7">
            {GRAINS.map((g) => (
              <TabsTrigger key={g.id} value={g.id} className="px-2.5 text-[11px]">
                {g.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>
      {!loaded ? (
        <div className="skeleton rounded-lg" style={{ height }} aria-busy />
      ) : shown.length === 0 || total.every((v) => v === 0) ? (
        <p className="grid place-items-center text-xs text-muted-foreground" style={{ height }}>
          Bu aralıkta kayıt yok.
        </p>
      ) : (
        <>
          <LineChart labels={loaded.labels} tipLabels={loaded.tipLabels} series={shown} height={height} format={fmt} />
          {shown.length > 1 && <Legend items={shown.map((s) => ({ key: s.key, name: s.name, color: s.color }))} />}
        </>
      )}
    </section>
  );
}
