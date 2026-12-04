import { useMemo, useState } from "react";
import { Flame, Layers, Sparkles } from "lucide-react";
import { formatDuration, type RhythmCell, type RhythmReport, type Tag } from "../api";
import { Badge } from "./ui/badge";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";
import { tagColor } from "../lib/tags";
import { cn } from "../lib/utils";

const DAYS = ["Pzt", "Sal", "Çar", "Per", "Cum", "Cmt", "Paz"];
type Metric = "deep" | "switches";

function pad(h: number) {
  return `${String(h).padStart(2, "0")}:00`;
}

/**
 * Çalışma Ritmi & Bölünme Haritası (7×24 ısı haritası) + Müşteri/Proje Parçalanma Maliyeti.
 */
export function RhythmPanel({
  rhythm,
  tags,
  weeks,
}: {
  rhythm: RhythmReport | null;
  tags: Map<string, Tag>;
  weeks: number;
}) {
  const [metric, setMetric] = useState<Metric>("deep");

  const { map, hours, maxVal } = useMemo(() => {
    const m = new Map<string, RhythmCell>();
    let minH = 8;
    let maxH = 20;
    let peak = 1;
    for (const c of rhythm?.cells ?? []) {
      m.set(`${c.weekday}:${c.hour}`, c);
      if (c.activeSeconds >= 10 * 60) {
        minH = Math.min(minH, c.hour);
        maxH = Math.max(maxH, c.hour);
      }
      const v = metric === "deep" ? c.deepSeconds : c.switches;
      if (v > peak) peak = v;
    }
    const hrs: number[] = [];
    for (let h = minH; h <= maxH; h++) hrs.push(h);
    return { map: m, hours: hrs, maxVal: peak };
  }, [rhythm, metric]);

  if (!rhythm) {
    return (
      <div className="rounded-xl border bg-card p-6 text-center text-xs text-muted-foreground">
        Çalışma ritmi hesaplanıyor…
      </div>
    );
  }

  const deepPct = rhythm.totalSeconds > 0 ? Math.round((rhythm.deepSeconds / rhythm.totalSeconds) * 100) : 0;

  return (
    <div className="space-y-4">
      <section className="rounded-xl border bg-card p-4 shadow-xs">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-1.5 text-[13px] font-semibold">
              <Sparkles className="size-3.5 text-primary" />
              Çalışma Ritmi & Bölünme Haritası
              <span className="font-normal text-muted-foreground">· son {weeks} hafta</span>
            </h2>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              Derin çalışma oranı: <b className="text-foreground">%{deepPct}</b>
              {rhythm.peakHours.length > 0 && (
                <>
                  {" · "}En kesintisiz saatlerin:{" "}
                  <b className="text-foreground">{rhythm.peakHours.map(pad).join(", ")}</b>
                </>
              )}
            </p>
          </div>
          <Tabs value={metric} onValueChange={(v) => setMetric(v as Metric)}>
            <TabsList className="h-7">
              <TabsTrigger value="deep" className="px-2.5 text-[11px]">
                Derin çalışma
              </TabsTrigger>
              <TabsTrigger value="switches" className="px-2.5 text-[11px]">
                Bölünme (geçiş)
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        <div className="overflow-x-auto">
          <div className="min-w-[560px] space-y-1">
            <div
              className="grid items-center gap-1 text-[10px] text-muted-foreground tabular"
              style={{ gridTemplateColumns: `36px repeat(${hours.length}, minmax(0, 1fr))` }}
            >
              <span />
              {hours.map((h) => (
                <span key={h} className="text-center">
                  {h % 2 === 0 ? String(h).padStart(2, "0") : ""}
                </span>
              ))}
            </div>
            {DAYS.map((day, wd) => (
              <div
                key={day}
                className="grid items-center gap-1"
                style={{ gridTemplateColumns: `36px repeat(${hours.length}, minmax(0, 1fr))` }}
              >
                <span className="text-[11px] text-muted-foreground">{day}</span>
                {hours.map((h) => {
                  const cell = map.get(`${wd}:${h}`);
                  const val = cell ? (metric === "deep" ? cell.deepSeconds : cell.switches) : 0;
                  const ratio = val > 0 ? Math.max(0.16, val / maxVal) : 0;
                  const title = cell
                    ? `${day} ${pad(h)} — Aktif: ${formatDuration(cell.activeSeconds)}, Derin: ${formatDuration(cell.deepSeconds)}, Geçiş: ${cell.switches}`
                    : `${day} ${pad(h)} — Veri yok`;
                  return (
                    <div
                      key={h}
                      title={title}
                      className={cn("h-6 rounded-[4px] border border-border/40 transition-opacity")}
                      style={{
                        background:
                          ratio === 0
                            ? "var(--muted)"
                            : metric === "deep"
                              ? `color-mix(in oklch, var(--primary) ${Math.round(ratio * 100)}%, transparent)`
                              : `color-mix(in oklch, var(--destructive) ${Math.round(ratio * 90)}%, transparent)`,
                        opacity: ratio === 0 ? 0.35 : 1,
                      }}
                    />
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="rounded-xl border bg-card shadow-xs">
        <div className="flex items-center justify-between gap-2 border-b px-4 py-3">
          <div>
            <h2 className="flex items-center gap-1.5 text-[13px] font-semibold">
              <Layers className="size-3.5 text-primary" />
              Proje Parçalanma Maliyeti
            </h2>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              Hangi proje uzun, temiz bloklarda ilerliyor; hangisi günü küçük parçalara bölüyor?
            </p>
          </div>
        </div>
        {rhythm.projects.length === 0 ? (
          <p className="px-4 py-5 text-xs text-muted-foreground">Bu dönemde yeterli proje bloğu yok.</p>
        ) : (
          <ul className="divide-y">
            {rhythm.projects.map((p) => {
              const tag = tags.get(p.projectId);
              const badgeVariant = p.score >= 65 ? "destructive" : p.score >= 35 ? "secondary" : "outline";
              return (
                <li
                  key={p.projectId}
                  className="grid grid-cols-[minmax(0,1fr)_96px_96px_110px] items-center gap-3 px-4 py-2.5 text-xs"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <i className="size-2 shrink-0 rounded-full" style={{ background: tagColor(tag) }} />
                    <span className="min-w-0">
                      <span className="block truncate text-[13px] font-medium">{tag?.name ?? "Silinen proje"}</span>
                      <span className="block text-[11px] text-muted-foreground tabular">
                        {formatDuration(p.totalSeconds)} · {p.blockCount} blok
                      </span>
                    </span>
                  </span>
                  <span className="text-right tabular" title="Ortalama kesintisiz blok süresi">
                    <span className="block font-medium">{formatDuration(p.avgBlockSeconds)}</span>
                    <span className="block text-[10px] text-muted-foreground">ort. blok</span>
                  </span>
                  <span className="text-right tabular" title="Saat başına uygulama değişimi">
                    <span className="block font-medium">{p.switchesPerHour.toFixed(1)}/sa</span>
                    <span className="block text-[10px] text-muted-foreground">geçiş</span>
                  </span>
                  <span className="flex items-center justify-end gap-1.5">
                    {p.score >= 65 && <Flame className="size-3.5 text-destructive" />}
                    <Badge variant={badgeVariant} className="text-[11px]">
                      {p.label}
                    </Badge>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
