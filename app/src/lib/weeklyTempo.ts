import { formatDuration, type Tag, type TrendSeries } from "../api";
import { formatHours } from "./insights";

export type TempoStatus = "ahead" | "steady" | "behind";

export type ProjectDelta = {
  id: string;
  name: string;
  color: number;
  currentSeconds: number;
  expectedSeconds: number;
  deltaSeconds: number;
};

export type WeeklyTempo = {
  /** Hafta başları (eskiden yeniye, son eleman süren hafta). */
  periods: string[];
  /** Her haftanın toplam süresi (saniye). */
  totals: number[];
  /** Kıyasın yapıldığı gün adı ("Çarşamba", "Hafta sonu" vb.). */
  dayLabel: string;
  /** Süren haftanın şu ana kadarki toplamı (saniye). */
  currentSeconds: number;
  /** Önceki tamamlanmış haftanın toplamı (saniye). */
  previousSeconds: number;
  /** İlk kayıttan bu yana tamamlanmış haftaların ortalaması (saniye). */
  averageSeconds: number;
  /** Bu haftanın şu ana kadarki kısmında ortalamaya göre beklenen süre (saniye). */
  expectedByNowSeconds: number;
  /** `currentSeconds - expectedByNowSeconds` (saniye). */
  deltaSeconds: number;
  /** `expectedByNowSeconds`'a göre yüzde fark. */
  deltaPct: number;
  /** Bu tempoyla haftanın tahmini kapanış süresi (saniye). */
  projectedSeconds: number;
  /** İş haftasının geçen oranı (0.1..1.0). */
  progress: number;
  /** Tamamlanmış (kayıtlı) hafta sayısı. */
  completedWeeks: number;
  status: TempoStatus;
  /** Kısa ana özet cümlesi. */
  headline: string;
  /** Ek akıllı içgörü maddeleri. */
  insights: string[];
  /** Farkı oluşturan projeler (en büyük mutlak farktan küçüğe, en çok 5). */
  projectDeltas: ProjectDelta[];
  /** Bu hafta ortalamasına göre en çok artan proje (varsa). */
  topRiser: { name: string; color: number; deltaSeconds: number } | null;
  /** Bu hafta son N haftanın rekorunu geçti mi? */
  isRecord: boolean;
};

const WEEKDAY_TR = ["Pazartesi", "Salı", "Çarşamba", "Perşembe", "Cuma", "Cumartesi", "Pazar"];

/**
 * 5 günlük iş haftasında (Pzt–Cum) `now` anına kadar geçen oransal ilerleme (0.15..1.0).
 * Hafta içi sabah saatlerinde aşırı projeksiyon oluşmaması için gün içi alt sınır 0.15'tir.
 */
export function workweekProgress(now: Date): number {
  const dow = (now.getDay() + 6) % 7; // Pzt=0 .. Paz=6
  if (dow >= 5) return 1;
  const hour = now.getHours() + now.getMinutes() / 60;
  const dayFrac = Math.max(0.15, Math.min(1, (hour - 9) / 9));
  return Math.max(0.1, Math.min(1, (dow + dayFrac) / 5));
}

function fmt(secs: number, asHours: boolean): string {
  return asHours ? formatHours(Math.abs(secs) / 3600) : formatDuration(Math.abs(secs));
}

/**
 * Haftalık serilerden canlı tempo analizi ve akıllı içgörüler üretir.
 * En az 2 tamamlanmış aktif hafta yoksa `null` döner (anlamlı kıyas için).
 */
export function computeWeeklyTempo(
  periods: string[],
  series: TrendSeries[],
  tags: Map<string, Tag>,
  now: Date = new Date(),
  asHours = false,
  projectSeries: TrendSeries[] = series,
): WeeklyTempo | null {
  const n = periods.length;
  if (n < 3) return null;

  const totals = new Array<number>(n).fill(0);
  for (const s of series) {
    for (let i = 0; i < n; i++) {
      totals[i] += s.seconds[i] ?? 0;
    }
  }

  const completedAll = totals.slice(0, -1);
  const firstActive = completedAll.findIndex((v) => v > 0);
  if (firstActive < 0) return null;
  const completed = completedAll.slice(firstActive);
  if (completed.length < 2) return null;

  const averageSeconds = Math.round(completed.reduce((a, b) => a + b, 0) / completed.length);
  if (averageSeconds < 30 * 60) return null;

  const currentSeconds = totals[n - 1] ?? 0;
  const previousSeconds = totals[n - 2] ?? 0;
  const progress = workweekProgress(now);
  const expectedByNowSeconds = Math.round(averageSeconds * progress);
  const deltaSeconds = currentSeconds - expectedByNowSeconds;
  const deltaPct = expectedByNowSeconds > 0 ? Math.round((deltaSeconds / expectedByNowSeconds) * 100) : 0;
  const projectedSeconds =
    progress >= 0.99 ? currentSeconds : Math.min(112 * 3600, Math.round(currentSeconds / Math.max(0.2, progress)));

  let status: TempoStatus = "steady";
  if (deltaSeconds >= 45 * 60 || (deltaPct >= 12 && deltaSeconds >= 20 * 60)) {
    status = "ahead";
  } else if (deltaSeconds <= -45 * 60 || (deltaPct <= -12 && deltaSeconds <= -20 * 60)) {
    status = "behind";
  }

  // Farkı oluşturan projeler (tamamlanmış haftalardaki kendi ortalamasının şu anki payına göre).
  const allProjectDeltas: ProjectDelta[] = [];
  let topRiser: WeeklyTempo["topRiser"] = null;
  for (const s of projectSeries) {
    if (!s.id) continue;
    const tag = tags.get(s.id);
    if (!tag || tag.kind !== "project") continue;
    const past = s.seconds.slice(firstActive, -1);
    if (past.length === 0) continue;
    const avg = past.reduce((a, b) => a + b, 0) / past.length;
    const expectedSeconds = Math.round(avg * progress);
    const currentSecondsProj = s.seconds[n - 1] ?? 0;
    const diff = currentSecondsProj - expectedSeconds;
    if (currentSecondsProj > 0 || expectedSeconds > 0) {
      allProjectDeltas.push({
        id: tag.id,
        name: tag.name,
        color: tag.color,
        currentSeconds: currentSecondsProj,
        expectedSeconds,
        deltaSeconds: diff,
      });
    }
    if (diff >= 30 * 60 && (!topRiser || diff > topRiser.deltaSeconds)) {
      topRiser = { name: tag.name, color: tag.color, deltaSeconds: diff };
    }
  }
  allProjectDeltas.sort((a, b) => Math.abs(b.deltaSeconds) - Math.abs(a.deltaSeconds));
  const significant = allProjectDeltas.filter((p) => Math.abs(p.deltaSeconds) >= 15 * 60);
  const projectDeltas = (significant.length > 0 ? significant : allProjectDeltas).slice(0, 5);

  const dow = (now.getDay() + 6) % 7;
  const dayLabel = WEEKDAY_TR[dow] ?? "Bugün";

  const maxCompleted = Math.max(...completed);
  const isRecord = completed.length >= 3 && currentSeconds > maxCompleted && currentSeconds > 0;

  let headline: string;
  if (status === "ahead") {
    headline = `Bu hafta ortalamana göre +${fmt(deltaSeconds, asHours)} öndesin (%${Math.abs(deltaPct)} daha yoğun)`;
  } else if (status === "behind") {
    headline = `Bu hafta ortalamana göre ${fmt(deltaSeconds, asHours)} daha sakin gidiyorsun (%${Math.abs(deltaPct)})`;
  } else {
    headline = `Bu hafta son ${completed.length} haftanın temposuyla dengede gidiyorsun`;
  }

  const insights: string[] = [];
  if (progress >= 0.2 && progress < 0.98 && currentSeconds > 0) {
    insights.push(
      `Bu tempoyla haftayı ~${fmt(projectedSeconds, asHours)} ile kapatacaksın (ort. ${fmt(averageSeconds, asHours)})`,
    );
  }
  if (isRecord) {
    insights.push(`Son ${completed.length} haftanın en yoğun haftasına ulaştın`);
  }
  if (topRiser) {
    insights.push(`En çok artış: ${topRiser.name} (+${fmt(topRiser.deltaSeconds, asHours)})`);
  }

  return {
    periods,
    totals,
    dayLabel,
    currentSeconds,
    previousSeconds,
    averageSeconds,
    expectedByNowSeconds,
    deltaSeconds,
    deltaPct,
    projectedSeconds,
    progress,
    completedWeeks: completed.length,
    status,
    headline,
    insights,
    projectDeltas,
    topRiser,
    isRecord,
  };
}
