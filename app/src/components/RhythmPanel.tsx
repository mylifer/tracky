import { useMemo, useState } from "react";
import { CalendarClock, Flame, Layers, ShieldCheck, Sparkles, Wallet } from "lucide-react";
import {
  formatDuration,
  type CalendarMeeting,
  type ClientContract,
  type RhythmCell,
  type RhythmReport,
  type Tag,
} from "../api";
import { Badge } from "./ui/badge";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";
import { useAnimatedNumber } from "../lib/motion";
import { tagColor } from "../lib/tags";
import { cn } from "../lib/utils";

function fmtMoney(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat("tr-TR", { style: "currency", currency, maximumFractionDigits: 0 }).format(amount);
  } catch {
    return `${Math.round(amount).toLocaleString("tr-TR")} ${currency}`;
  }
}

function hourlyRateOf(c: ClientContract | undefined, dayHours: number): number | null {
  if (!c) return null;
  if (c.dailyRate && c.dailyRate > 0) return c.dailyRate / (dayHours || 8);
  if (c.period === "total") return null;
  const days = c.totalDays ?? (c.weeklyDays ? Math.round(c.weeklyDays * 4.33 * 10) / 10 : null);
  if (c.monthlyInvoice && c.monthlyInvoice > 0 && days && days > 0) {
    return c.monthlyInvoice / days / (dayHours || 8);
  }
  return null;
}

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
  meetings = [],
  contracts = {},
  links = {},
  dayHours = 8,
}: {
  rhythm: RhythmReport | null;
  tags: Map<string, Tag>;
  weeks: number;
  meetings?: CalendarMeeting[];
  contracts?: Record<string, ClientContract>;
  links?: Record<string, string>;
  dayHours?: number;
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

  const deepPct = rhythm && rhythm.totalSeconds > 0 ? Math.round((rhythm.deepSeconds / rhythm.totalSeconds) * 100) : 0;

  // Toplantı yükü, maliyeti ve Derin Çalışma Koruma Skoru (0..100).
  const activeMeetings = meetings.filter((m) => !m.ignored && m.attendance?.status !== "skipped");
  const peakSet = new Set(rhythm?.peakHours ?? []);
  const nowMs = Date.now();
  let countedMeetings = 0;
  let meetingSeconds = 0;
  let peakMeetingSeconds = 0;
  const costByCurrency = new Map<string, number>();

  for (const m of activeMeetings) {
    const startMs = Date.parse(m.attendance?.start ?? m.start);
    const rawEndMs = Math.min(Date.parse(m.attendance?.end ?? m.end), nowMs);
    if (!(rawEndMs > startMs)) continue;
    const endMs = Math.min(rawEndMs, startMs + 8 * 3600_000);
    const secs = (endMs - startMs) / 1000;
    countedMeetings += 1;
    meetingSeconds += secs;

    // Çok saatli toplantıları saat sınırlarından bölerek her saat dilimine düşen gerçek süreyi hesapla.
    let cursor = startMs;
    while (cursor < endMs) {
      const d = new Date(cursor);
      const nextHour = new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours() + 1, 0, 0, 0).getTime();
      const segEnd = Math.min(endMs, nextHour > cursor ? nextHour : cursor + 3600_000);
      if (peakSet.has(d.getHours())) {
        peakMeetingSeconds += (segEnd - cursor) / 1000;
      }
      cursor = segEnd;
    }

    const clientId = m.projectId ? links[m.projectId] : undefined;
    const contract = clientId ? contracts[clientId] : undefined;
    const rate = hourlyRateOf(contract, dayHours);
    if (rate && contract) {
      const cur = contract.currency || "TRY";
      costByCurrency.set(cur, (costByCurrency.get(cur) ?? 0) + (secs / 3600) * rate);
    }
  }

  const meetingSharePct =
    rhythm && rhythm.totalSeconds > 0 ? Math.min(100, Math.round((meetingSeconds / rhythm.totalSeconds) * 100)) : 0;
  const peakIntrusionPenalty = meetingSeconds > 0 ? Math.round((peakMeetingSeconds / meetingSeconds) * 25) : 0;
  const protectionScore = rhythm
    ? Math.max(
        0,
        Math.min(
          100,
          Math.round(deepPct * 0.75 + Math.max(0, 100 - meetingSharePct * 2) * 0.25 - peakIntrusionPenalty),
        ),
      )
    : 0;
  const animatedScore = useAnimatedNumber(protectionScore, 550);
  const costEntries = [...costByCurrency.entries()];

  if (!rhythm) {
    return (
      <div className="rounded-xl border bg-card p-6 text-center text-xs text-muted-foreground">
        Çalışma ritmi hesaplanıyor…
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Derin Çalışma Koruma Skoru & Toplantı Maliyeti */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-xl border bg-card p-3.5 shadow-xs">
          <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
            <span className="flex items-center gap-1.5">
              <ShieldCheck className="size-3.5 text-emerald-500" />
              Derin Çalışma Koruma Skoru
            </span>
            <span className="font-semibold text-foreground tabular">{Math.round(animatedScore)} / 100</span>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className={cn(
                "bar-grow-x h-full rounded-full transition-[width,background-color] duration-500 ease-[var(--ease-out-expo)]",
                protectionScore >= 70 ? "bg-emerald-500" : protectionScore >= 45 ? "bg-amber-500" : "bg-destructive",
              )}
              style={{ width: `${protectionScore}%` }}
            />
          </div>
          <p className="mt-2 text-[11px] text-muted-foreground">
            {rhythm.peakHours.length > 0
              ? `En verimli saatlerin: ${rhythm.peakHours.map(pad).join(", ")} — toplantısız koru.`
              : `Derin çalışma oranı %${deepPct}.`}
          </p>
        </div>

        <div className="rounded-xl border bg-card p-3.5 shadow-xs">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
            <CalendarClock className="size-3.5 text-primary" />
            Toplantı yükü · son {weeks} hafta
          </div>
          <div className="mt-1 text-lg font-semibold tabular">
            {meetingSeconds > 0 ? formatDuration(meetingSeconds) : "0 dk"}
          </div>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {countedMeetings > 0
              ? `${countedMeetings} toplantı · toplam çalışmanın %${meetingSharePct}'i`
              : "Bu dönemde takvim toplantısı yok"}
          </p>
        </div>

        <div className="rounded-xl border bg-card p-3.5 shadow-xs">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
            <Wallet className="size-3.5 text-amber-500" />
            Toplantı efor maliyeti
          </div>
          <div className="mt-1 text-lg font-semibold tabular">
            {costEntries.length > 0 ? costEntries.map(([cur, amt]) => fmtMoney(amt, cur)).join(" + ") : "—"}
          </div>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {costEntries.length > 0
              ? "Müşteri günlük ücretine göre toplantı efor karşılığı"
              : "Müşteriler'den günlük ücret girince hesaplanır"}
          </p>
        </div>
      </div>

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
                      className={cn(
                        "h-6 rounded-[4px] border border-border/40 transition-[background-color,opacity,transform,box-shadow] duration-200 ease-out hover:z-10 hover:scale-110 hover:ring-1 hover:ring-foreground/30",
                      )}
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
