import type { BudgetUsage, ClientContract } from "../api";

/** Çekirdekten gelen `BudgetUsage` kaydının aylık yenilenen bütçe olup olmadığı. */
export function isMonthlyBudget(u: Pick<BudgetUsage, "period"> | null | undefined): boolean {
  return u?.period === "monthly";
}

/** Sözleşmenin tek seferlik toplam bütçe mi (yoksa varsayılan aylık yenilenen mi) olduğu. */
export function isTotalContract(c: Pick<ClientContract, "period"> | null | undefined): boolean {
  return c?.period === "total";
}

const daysFormat = new Intl.NumberFormat("tr-TR", { maximumFractionDigits: 1 });

/** Saniyeyi adam-güne çevirip yazar: "12,5". */
export function formatDays(seconds: number, dayHours: number): string {
  return daysFormat.format(seconds / ((dayHours || 8) * 3600));
}

/** Harcanan / bütçe (1 = doldu). */
export function budgetRatio(u: BudgetUsage): number {
  return u.budgetSeconds > 0 ? u.usedSeconds / u.budgetSeconds : 0;
}

/** Durum: bütçe dolduysa "over", uyarı eşiğini geçtiyse "near" (eşiğe çekirdek karar verir). */
export function budgetState(u: BudgetUsage): "ok" | "near" | "over" {
  return u.level === "reached" ? "over" : u.level === "near" ? "near" : "ok";
}

/**
 * Haftalık sürelerden kalan bütçe eğrisi (saniye): ilk öğe dönemin başında, sonrakiler her
 * haftanın sonunda (son hafta sürüyor: şimdi). `used` bugüne kadarki toplam; dönemden önceki
 * harcama ilk öğeye yansır. Bütçe aşıldıysa değerler eksiye düşer.
 */
export function burnDown(budgetSeconds: number, usedSeconds: number, weekly: number[]): number[] {
  const out = [budgetSeconds - usedSeconds];
  for (let i = weekly.length - 1; i >= 0; i--) out.unshift(out[0] + weekly[i]);
  return out;
}

/**
 * Bu hızla bütçe kaç haftada biter? Hız, süren hafta hariç son 4 haftanın (çalışılan
 * haftalar) ortalaması; hiç çalışılmadıysa ya da bütçe bittiyse `null`.
 */
export function weeksLeft(remainingSeconds: number, weekly: number[]): number | null {
  if (remainingSeconds <= 0) return null;
  const worked = weekly
    .slice(0, -1)
    .slice(-4)
    .filter((v) => v > 0);
  if (worked.length === 0) return null;
  const avg = worked.reduce((a, b) => a + b, 0) / worked.length;
  return avg > 0 ? remainingSeconds / avg : null;
}

export type MonthlyPace = {
  status: "over" | "fast" | "slow" | "on_track";
  /** Ayın iş günlerinin yüzde kaçı geçti (0..100). */
  monthPct: number;
  /** Bütçenin yüzde kaçı kullanıldı. */
  usedPct: number;
  /** Kısa, anlaşılır Türkçe tempo özeti. */
  message: string;
};

/**
 * Ay ortası tempo kılavuzu: içinde bulunulan ayın geçen iş günleriyle (Pzt–Cum) bütçe
 * kullanım hızını kıyaslar; erken bitiş veya geride kalma uyarısı üretir.
 */
export function monthlyPace(usedAg: number, budgetAg: number, now = new Date()): MonthlyPace | null {
  if (!(budgetAg > 0)) return null;
  const year = now.getFullYear();
  const month = now.getMonth();
  const todayDay = now.getDate();
  const totalDays = new Date(year, month + 1, 0).getDate();

  let totalWorkdays = 0;
  let elapsedWorkdays = 0;
  for (let d = 1; d <= totalDays; d++) {
    const wd = new Date(year, month, d).getDay();
    if (wd !== 0 && wd !== 6) {
      totalWorkdays += 1;
      if (d <= todayDay) elapsedWorkdays += 1;
    }
  }
  if (totalWorkdays === 0) return null;
  const remainingWorkdays = Math.max(0, totalWorkdays - elapsedWorkdays);
  const progress = elapsedWorkdays / totalWorkdays;
  const monthPct = Math.round(progress * 100);
  const usedPct = Math.round((usedAg / budgetAg) * 100);
  const expectedByNow = budgetAg * progress;
  const fmt = (v: number) => (Math.round(v * 10) / 10).toLocaleString("tr-TR", { maximumFractionDigits: 1 });

  if (usedAg >= budgetAg + 0.05) {
    return {
      status: "over",
      monthPct,
      usedPct,
      message: `Bu ayki bütçe ${fmt(usedAg - budgetAg)} ag aşıldı (%${usedPct}).`,
    };
  }
  if (elapsedWorkdays >= 2 && usedAg > expectedByNow * 1.18 && usedAg >= 1) {
    const ratePerWorkday = usedAg / elapsedWorkdays;
    const daysToFinish = Math.max(0, (budgetAg - usedAg) / ratePerWorkday);
    const earlyDays = Math.round(remainingWorkdays - daysToFinish);
    return {
      status: "fast",
      monthPct,
      usedPct,
      message:
        earlyDays >= 1
          ? `Ayın %${monthPct}'indesin ama bütçenin %${usedPct}'ini kullandın — bu hızla ~${earlyDays} iş günü erken bitecek.`
          : `Ayın %${monthPct}'indesin ama bütçenin %${usedPct}'ini kullandın — hedef hızın üzerindesin.`,
    };
  }
  if (elapsedWorkdays >= 4 && remainingWorkdays > 0 && usedAg < expectedByNow * 0.78) {
    const behind = expectedByNow - usedAg;
    const remainingAg = Math.max(0, budgetAg - usedAg);
    if (remainingAg > remainingWorkdays) {
      return {
        status: "slow",
        monthPct,
        usedPct,
        message: `Ay içi hedefin ${fmt(behind)} ag gerisindesin — kalan ${remainingWorkdays} iş gününde ${fmt(remainingAg)} ag gerekiyor (standart iş gününü aşıyor).`,
      };
    }
    const neededPerWeek = (remainingAg / remainingWorkdays) * 5;
    return {
      status: "slow",
      monthPct,
      usedPct,
      message: `Ay içi hedefin ${fmt(behind)} ag gerisindesin — tamamlamak için kalan ${remainingWorkdays} iş gününde haftada ~${fmt(neededPerWeek)} gün ayırman gerekir.`,
    };
  }
  return {
    status: "on_track",
    monthPct,
    usedPct,
    message: `Ayın %${monthPct}'indesin, bütçenin %${usedPct}'i kullanıldı — tempo dengede.`,
  };
}
